import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.ts";

const LIST = `/workspace/${WORKSPACE}/sectors`;
const PRINT = `${LIST}/sec_print`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

const region = (name: string) => within(screen.getByRole("region", { name }));

async function openTab(app: Awaited<ReturnType<typeof renderApp>>, name: string) {
  await app.user.click(await screen.findByRole("tab", { name }));
  return within(await screen.findByRole("region", { name }));
}

describe("a sector's overview", () => {
  test("the kill switch pauses the sector with a reason, and resumes it", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Print" });
    const toggle = await screen.findByRole("switch", { name: "Print runs" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await app.user.click(toggle);
    const dialog = within(await screen.findByRole("dialog", { name: "Pause Print?" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Reason" }), "Paper shortage");
    await app.user.click(dialog.getByRole("button", { name: "Pause sector" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.find((call) => call.method === "pauseSector")?.params.reason).toBe("Paper shortage");
    expect(await screen.findByText(/Paper shortage/)).toBeDefined();
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Print runs" }).getAttribute("aria-checked")).toBe("false"),
    );
    expect(sectors.sectors[0]?.status).toBe("paused");

    await app.user.click(screen.getByRole("switch", { name: "Print runs" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Print runs" }).getAttribute("aria-checked")).toBe("true"),
    );
    expect(sectors.sectors[0]?.status).toBe("active");
  });

  test("a pause without a reason sends none", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Print runs" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Pause Print?" }));
    await app.user.click(dialog.getByRole("button", { name: "Pause sector" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.find((call) => call.method === "pauseSector")?.params.reason).toBeNull();
  });

  test("the month's spend against the cap, and the coverage by period", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Print" });
    const budget = within(await screen.findByRole("region", { name: "This month's budget" }));
    expect(await budget.findByText("$50.00 of $200.00 spent")).toBeDefined();
    expect(budget.getByText(/\$140\.00 left this month\./)).toBeDefined();
    expect(budget.getByText(/\$10\.00 is held by work in progress\./)).toBeDefined();
    expect(budget.getByRole("meter", { name: "Share of the monthly cap spent" })).toBeDefined();

    const coverage = region("Knowledge coverage");
    const week = await coverage.findByRole("figure", { name: "Knowledge coverage, last 7 days" });
    expect(within(week).getByText("60%")).toBeDefined();
    expect(coverage.getByText("10 decisions counted.")).toBeDefined();
    await app.user.click(coverage.getByRole("tab", { name: "30 days" }));
    const month = await coverage.findByRole("figure", { name: "Knowledge coverage, last 30 days" });
    expect(within(month).getByText("75%")).toBeDefined();
  });

  test("a sector with nothing decided says so, and a member sees no spend", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_tomas", server });
    await screen.findByRole("heading", { level: 1, name: "Shipping" });
    expect(await screen.findByText("Nothing was decided in this period yet.")).toBeDefined();
    expect(screen.queryByRole("region", { name: "This month's budget" })).toBeNull();
    // Not a lead nor an admin: the switch shows the state but does not move.
    expect(screen.getByRole("switch", { name: "Shipping runs" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText("Only the sector's lead or a workspace admin can pause or resume it."),
    ).toBeDefined();
    expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
  });

  test("the lead renames the sector but sets no budget and archives nothing", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    const settings = within(await screen.findByRole("region", { name: "Settings" }));
    expect(settings.queryByRole("textbox", { name: "Monthly cap (USD)" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Archive or delete" })).toBeNull();
    const name = settings.getByRole("textbox", { name: /Name/ });
    await app.user.clear(name);
    await app.user.type(name, "Printing");
    await app.user.click(settings.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Printing" })).toBeDefined();
    expect(sectors.sectors[0]?.name).toBe("Printing");
    expect(server.calls.find((call) => call.method === "updateSector")?.params).not.toHaveProperty(
      "budgetPerMonthUsd",
    );
  });

  test("an admin changes the cap", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const settings = within(await screen.findByRole("region", { name: "Settings" }));
    const cap = settings.getByRole("textbox", { name: "Monthly cap (USD)" });
    expect((cap as HTMLInputElement).value).toBe("200");
    await app.user.clear(cap);
    await app.user.click(settings.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sectors.sectors[0]?.budgetPerMonthUsd).toBeNull());
  });

  test("deleting a sector with history offers to archive it instead", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const danger = within(await screen.findByRole("region", { name: "Archive or delete" }));
    await app.user.click(danger.getByRole("button", { name: "Delete sector" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Print?" }));
    await app.user.click(confirm.getByRole("button", { name: "Delete sector" }));
    expect(await danger.findByText("This sector has history")).toBeDefined();
    expect(danger.getByRole("button", { name: "Delete sector" }).hasAttribute("disabled")).toBe(true);
    expect(app.address()).toBe(PRINT);

    await app.user.click(danger.getAllByRole("button", { name: "Archive sector" })[0] as HTMLElement);
    const archive = within(await screen.findByRole("alertdialog", { name: "Archive Print?" }));
    await app.user.click(archive.getByRole("button", { name: "Archive sector" }));
    expect(
      await screen.findByText("This sector is archived: it keeps its history and runs nothing."),
    ).toBeDefined();
    expect(sectors.sectors[0]?.archivedAt).not.toBeNull();
  });

  test("a sector with no history is deleted and the hub opens", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const danger = within(await screen.findByRole("region", { name: "Archive or delete" }));
    await app.user.click(danger.getByRole("button", { name: "Delete sector" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Shipping?" }));
    await app.user.click(confirm.getByRole("button", { name: "Delete sector" }));
    await waitFor(() => expect(app.address()).toBe(LIST));
    expect(sectors.sectors.some((row) => row.id === "sec_shipping")).toBe(false);
  });

  test("a sector that does not exist says so", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_nope`, signedInAs: "usr_ana", server });
    expect(await screen.findByText("This sector could not be loaded")).toBeDefined();
  });
});

describe("a sector's tabs", () => {
  test("processes: state, version, a link to each, and pause for who runs the sector", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    const tab = await openTab(app, "Processes");
    const refunds = within(await tab.findByRole("article", { name: "Refund requests" }));
    expect(refunds.getByText("Active")).toBeDefined();
    expect(refunds.getByText("Version 3")).toBeDefined();
    expect(refunds.getByRole("link", { name: "Refund requests" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/processes/proc_refunds`,
    );
    const quotes = within(tab.getByRole("article", { name: "Quotes" }));
    expect(quotes.getByText("Draft")).toBeDefined();
    expect(quotes.getByText("Not published")).toBeDefined();
    expect(quotes.queryByRole("button")).toBeNull();
    expect(tab.queryByRole("article", { name: "Ticket triage" })).toBeNull();
    expect(tab.getByRole("link", { name: "All processes" })).toBeDefined();

    await app.user.click(refunds.getByRole("button", { name: "Pause" }));
    expect(await refunds.findByRole("button", { name: "Resume" })).toBeDefined();
    expect(sectors.processes[0]?.status).toBe("paused");
  });

  test("processes: someone who doesn't run the sector only reads them", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Processes");
    await tab.findByRole("article", { name: "Refund requests" });
    expect(tab.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  test("local knowledge: the sector's pages, policies first, official or draft", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Local knowledge");
    const titles = (await tab.findAllByRole("article")).map((each) => each.getAttribute("aria-label"));
    expect(titles).toEqual(["Discount policy", "Paper suppliers"]);
    const policy = within(tab.getByRole("article", { name: "Discount policy" }));
    expect(policy.getByText("Policy")).toBeDefined();
    expect(policy.getByText("Official")).toBeDefined();
    expect(policy.getByRole("link").getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/wiki/discount-policy`,
    );
    expect(within(tab.getByRole("article", { name: "Paper suppliers" })).getByText("Draft")).toBeDefined();
  });

  test("decisions: what waits on a person, then what was settled", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Decisions");
    const pending = within(await tab.findByRole("list", { name: "Waiting on someone" }));
    const card = within(pending.getByRole("article", { name: "Can we print on recycled card?" }));
    expect(card.getByText("Knowledge gap")).toBeDefined();
    expect(card.getByText("No page says which card stock is allowed.")).toBeDefined();
    expect(card.getByRole("link").getAttribute("href")).toBe(`/workspace/${WORKSPACE}/decisions/dec_card`);
    const closed = within(await tab.findByRole("list", { name: "Recently settled" }));
    const invoices = within(closed.getByRole("article", { name: "Send the invoice batch" }));
    expect(invoices.getByText("Resolved")).toBeDefined();
    expect(invoices.getByText("Chose: approve")).toBeDefined();
    expect(tab.queryByText("Refund over the limit")).toBeNull();
  });

  test("decisions: nothing pending says so", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Decisions");
    expect(await tab.findByText("Nothing waits on a person")).toBeDefined();
    expect(await tab.findByText("Nothing settled yet.")).toBeDefined();
  });

  test("exception chat: the channels named after the sector, and why chat is for exceptions", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Exception chat");
    expect(tab.getByText("Chat is for exceptions")).toBeDefined();
    const queue = within(await tab.findByRole("article", { name: "print-queue" }));
    expect(queue.getByRole("link").getAttribute("href")).toBe(`/workspace/${WORKSPACE}/channel/ch_print`);
    expect(tab.queryByRole("article", { name: "general" })).toBeNull();
  });

  test("exception chat: a sector with no channel explains how to get one", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Exception chat");
    expect(await tab.findByText("No channel for this sector")).toBeDefined();
    expect(tab.getByText("Channels named #shipping or starting with #shipping- show up here.")).toBeDefined();
  });
});
