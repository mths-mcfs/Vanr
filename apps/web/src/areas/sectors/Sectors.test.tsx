import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";
import { filterSectors, iconOf, parseBudget, sectorPages, toneOf } from "./shared.ts";

const LIST = `/workspace/${WORKSPACE}/sectors`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

function rowNames(list: HTMLElement) {
  return within(list)
    .getAllByRole("link")
    .map((link) => link.querySelector(".sectors__name")?.textContent);
}

describe("the sectors list", () => {
  test("each live sector is a row with what it does, and says only when it is paused", async () => {
    const { server } = setup();
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const live = await screen.findByRole("list", { name: "Sectors" });
    expect(rowNames(live)).toEqual(["Print", "Shipping", "Support"]);
    const print = within(live).getByRole("link", { name: /Print/ });
    expect(print.getAttribute("href")).toBe(`${LIST}/sec_print`);
    expect(within(print).getByText("Print jobs for the shops")).toBeDefined();
    expect(within(print).queryByText(/running/i) === null).toBe(true);
    const support = within(live).getByRole("link", { name: /Support/ });
    expect(within(support).getByText("paused")).toBeDefined();
    expect(screen.queryByText(/a month/) === null).toBe(true);
    expect(screen.queryByText("Refund storm") === null).toBe(true);
  });

  test("the archived sectors keep their history in a group of their own", async () => {
    const { server } = setup();
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const archived = await screen.findByRole("list", { name: "Archived" });
    expect(rowNames(archived)).toEqual(["Wholesale"]);
    expect(within(screen.getByRole("list", { name: "Sectors" })).queryByText("Wholesale") === null).toBe(
      true,
    );
    expect(within(screen.getByRole("main")).queryByRole("tab") === null).toBe(true);
  });

  test("a member sees the list and cannot create a sector, not even at the form's address", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}?new=1`, signedInAs: "usr_tomas", server });
    await screen.findByRole("list", { name: "Sectors" });
    expect(screen.queryByRole("button", { name: "New sector" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Create sector" }) === null).toBe(true);
  });

  test("a short list has no search; a long one narrows as the person types", async () => {
    const { server, sectors } = setup();
    const short = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "Sectors" });
    expect(screen.queryByRole("searchbox") === null).toBe(true);
    short.unmount();

    const [first] = sectors.sectors;
    if (first === undefined) throw new Error("the fake has sectors");
    for (const name of ["Billing", "Legal", "Marketing", "People"])
      sectors.sectors.push({
        ...first,
        id: `sec_${name.toLowerCase()}`,
        name,
        slug: name.toLowerCase(),
        description: "",
      });
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server: server });
    await screen.findByRole("list", { name: "Sectors" });
    await app.user.type(screen.getByRole("searchbox", { name: "Find a sector" }), "shops");
    await waitFor(() =>
      expect(rowNames(screen.getByRole("list", { name: "Sectors" }))).toEqual(["Print", "Support"]),
    );
    expect(screen.queryByRole("list", { name: "Archived" }) === null).toBe(true);
    await app.user.type(screen.getByRole("searchbox", { name: "Find a sector" }), "zzz");
    expect(await screen.findByText("No sector matches the search.")).toBeDefined();
  });

  test("with no sectors, the screen says so in one sentence beside its one action", async () => {
    const { server, sectors } = setup();
    sectors.sectors = [];
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText(/^No sectors yet\. Create one/)).toBeDefined();
    expect(screen.getAllByRole("button", { name: "New sector" }).length).toBe(1);
  });

  test("a list that fails says so and tries again", async () => {
    const { server } = setup();
    // The first call and its three retries fail; the person's retry gets through. The hub and the
    // frame's column ask for the same list, so they share those four calls.
    server.force("listSectors", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The sectors could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Sectors" })).toBeDefined();
  });

  test("shows exception summaries from one batched request and hides noise on calm sectors", async () => {
    const { server, sectors } = setup();
    const baseRun = sectors.runs[0];
    const baseDecision = sectors.decisions[0];
    if (!baseRun || !baseDecision) throw new Error("missing fake seed");
    sectors.runs.push(
      { ...baseRun, id: "prun_fail_1", status: "failed", wait: null, finishedAt: "2026-11-09T09:00:00.000Z" },
      { ...baseRun, id: "prun_fail_2", status: "failed", wait: null, finishedAt: "2026-11-09T10:00:00.000Z" },
    );
    sectors.budgets.set("sec_print", {
      limitUsd: 200,
      spentUsd: 250,
      reservedUsd: 0,
      remainingUsd: 0,
      paused: false,
      period: "2026-11",
    });
    sectors.budgets.set("sec_shipping", {
      limitUsd: 200,
      spentUsd: 0.004,
      reservedUsd: 0,
      remainingUsd: 199.996,
      paused: false,
      period: "2026-11",
    });
    for (let i = 0; i < 101; i++) {
      sectors.decisions.push({ ...baseDecision, id: `dec_bulk_${i}`, title: `Gap ${i}` });
    }
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const live = await screen.findByRole("list", { name: "Sectors" });
    const print = within(live).getByRole("link", { name: /Print/ });
    expect(await within(print).findByText("2 failed")).toBeDefined();
    expect(within(print).getByText("2 failed").getAttribute("data-tone")).toBe("danger");
    expect(within(print).getByText("100+ waiting").getAttribute("data-tone")).toBe("decision");
    expect(within(print).getByText("$250 of $200").getAttribute("data-tone")).toBe("danger");
    expect(within(print).queryByText(/running/i)).toBeNull();
    expect(within(print).queryByText(/a month/)).toBeNull();

    const shipping = within(live).getByRole("link", { name: /Shipping/ });
    expect(shipping.querySelector(".sectors__summary")).toBeNull();
    expect(server.calls.filter((call) => call.method === "listSectorSummaries")).toHaveLength(1);
  });

  test("shows spend without cap for admins, hides spend for members, and degrades cleanly on summary error", async () => {
    const { server, sectors } = setup();
    sectors.budgets.set("sec_shipping", {
      limitUsd: null,
      spentUsd: 35,
      reservedUsd: 0,
      remainingUsd: null,
      paused: false,
      period: "2026-11",
    });
    const adminView = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const liveAdmin = await screen.findByRole("list", { name: "Sectors" });
    expect(
      await within(within(liveAdmin).getByRole("link", { name: /Shipping/ })).findByText("$35"),
    ).toBeDefined();
    expect(server.calls.filter((call) => call.method === "listSectorSummaries")).toHaveLength(1);
    adminView.unmount();

    const memberServer = newServer();
    const memberSectors = new FakeSectors(memberServer);
    memberSectors.members.push({
      sectorId: "sec_shipping",
      userId: "usr_tomas",
      role: "member",
      createdAt: "",
    });
    memberSectors.budgets.set("sec_shipping", {
      limitUsd: null,
      spentUsd: 35,
      reservedUsd: 0,
      remainingUsd: null,
      paused: false,
      period: "2026-11",
    });
    const memberView = await renderApp({ path: LIST, signedInAs: "usr_tomas", server: memberServer });
    const liveMember = await screen.findByRole("list", { name: "Sectors" });
    expect(within(within(liveMember).getByRole("link", { name: /Shipping/ })).queryByText("$35")).toBeNull();
    expect(memberServer.calls.filter((call) => call.method === "listSectorSummaries")).toHaveLength(1);
    memberView.unmount();

    const failingServer = newServer();
    new FakeSectors(failingServer);
    failingServer.force("listSectorSummaries", { kind: "error", status: 500, code: "internal" }, 1);
    await renderApp({ path: LIST, signedInAs: "usr_ana", server: failingServer });
    const liveFallback = await screen.findByRole("list", { name: "Sectors" });
    expect(rowNames(liveFallback)).toEqual(["Print", "Shipping", "Support"]);
    expect(
      within(within(liveFallback).getByRole("link", { name: /Support/ })).getByText("paused"),
    ).toBeDefined();
    expect(failingServer.calls.filter((call) => call.method === "listSectorSummaries")).toHaveLength(1);
  });
});

describe("creating a sector", () => {
  test("the form has its own address, and creating opens the new sector", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New sector" }));
    expect(app.address()).toBe(`${LIST}?new=1`);
    const form = within(await screen.findByRole("group", { name: "New sector" }));
    const create = form.getByRole("button", { name: "Create sector" });
    expect(create.hasAttribute("disabled")).toBe(true);
    await app.user.type(form.getByRole("textbox", { name: /Name/ }), "Finance");
    await app.user.type(form.getByRole("textbox", { name: "What it is for" }), "Invoices and payments");
    await app.user.type(form.getByRole("textbox", { name: "Monthly cap (USD)" }), "abc");
    expect(form.getByText("Write an amount in dollars, such as 250, or leave it blank.")).toBeDefined();
    expect(create.hasAttribute("disabled")).toBe(true);
    await app.user.clear(form.getByRole("textbox", { name: "Monthly cap (USD)" }));
    await app.user.type(form.getByRole("textbox", { name: "Monthly cap (USD)" }), "150");
    await app.user.click(create);
    await waitFor(() => expect(app.address()).toBe(`${LIST}/sec_finance`));
    expect(sectors.sectors.find((row) => row.id === "sec_finance")).toMatchObject({
      description: "Invoices and payments",
      budgetPerMonthUsd: 150,
    });
  });

  test("the form offers to ask the Principal Agent instead, and cancel goes back to the list", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}?new=1`, signedInAs: "usr_ana", server });
    await screen.findByRole("group", { name: "New sector" });
    const ask = await screen.findByRole("link", { name: /^Talk to / });
    expect(ask.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/agent`);
    await app.user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("list", { name: "Sectors" })).toBeDefined();
    expect(app.address()).toBe(LIST);
  });

  test("a name another sector uses is refused in the form", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}?new=1`, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("group", { name: "New sector" }));
    await app.user.type(form.getByRole("textbox", { name: /Name/ }), "Print");
    await app.user.click(form.getByRole("button", { name: "Create sector" }));
    expect(await form.findByText("Another sector already uses this name. Pick another.")).toBeDefined();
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

  test("a sector's icon comes from the words of its name, in either language", () => {
    const icon = (name: string, slug = "") => iconOf({ name, slug });
    expect(icon("Finance")).toBe(icon("Financeiro"));
    expect(icon("Atendimento")).toBe(icon("Support"));
    expect(icon("Comercial")).toBe(icon("Sales"));
    expect(icon("Logística")).toBe(icon("Shipping"));
    expect(icon("Finance")).not.toBe(icon("Support"));
    expect(icon("Kiln B")).toBe(icon("Zebra"));
    expect(icon("Kiln B")).not.toBe(icon("Finance"));
  });

  test("a cap is blank, or dollars from zero up to the server's ceiling", () => {
    expect(parseBudget("")).toEqual({ ok: true, value: null });
    expect(parseBudget(" 12,5 ")).toEqual({ ok: true, value: 12.5 });
    expect(parseBudget("-1")).toEqual({ ok: false });
    expect(parseBudget("2000000")).toEqual({ ok: false });
    expect(parseBudget("ten")).toEqual({ ok: false });
  });

  test("a sector's pages are its own, policies first", () => {
    const { pages } = new FakeSectors(newServer());
    expect(sectorPages(pages, "sec_print").map((each) => each.title)).toEqual([
      "Discount policy",
      "Paper suppliers",
    ]);
  });
});
