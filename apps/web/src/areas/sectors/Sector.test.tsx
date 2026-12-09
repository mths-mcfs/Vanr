import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";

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
    const resume = within(await screen.findByRole("alertdialog", { name: "Resume Print?" }));
    await app.user.click(resume.getByRole("button", { name: "Resume sector" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Print runs" }).getAttribute("aria-checked")).toBe("true"),
    );
    expect(sectors.sectors[0]?.status).toBe("active");
    expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Print runs" }));
  });

  test("closing the pause dialog puts the focus back on the switch", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const toggle = await screen.findByRole("switch", { name: "Print runs" });
    toggle.focus();
    await app.user.keyboard(" ");
    await screen.findByRole("dialog", { name: "Pause Print?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  test("a pause while the name is being edited keeps what was typed", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    const settings = within(await screen.findByRole("region", { name: "Settings" }));
    const name = settings.getByRole("textbox", { name: /Name/ });
    await app.user.clear(name);
    await app.user.type(name, "Printing");
    await app.user.click(screen.getByRole("switch", { name: "Print runs" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Pause Print?" }));
    await app.user.click(dialog.getByRole("button", { name: "Pause sector" }));
    await waitFor(() => expect(sectors.sectors[0]?.status).toBe("paused"));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Print runs" }).getAttribute("aria-checked")).toBe("false"),
    );
    expect((settings.getByRole("textbox", { name: /Name/ }) as HTMLInputElement).value).toBe("Printing");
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
    // The meter is what was spent; what work in progress holds is said apart.
    expect(budget.getByRole("meter", { name: "Share of the monthly cap spent" }).getAttribute("value")).toBe(
      "50",
    );

    const coverage = region("Knowledge coverage");
    const week = await coverage.findByRole("figure", { name: "Knowledge coverage, last 7 days" });
    expect(within(week).getByText("60%")).toBeDefined();
    expect(coverage.getByText("10 decisions counted.")).toBeDefined();
    await app.user.click(coverage.getByRole("tab", { name: "30 days" }));
    const month = await coverage.findByRole("figure", { name: "Knowledge coverage, last 30 days" });
    expect(within(month).getByText("75%")).toBeDefined();
  });

  test("a sector with nothing decided says so, and a member sees no spend", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_shipping", userId: "usr_tomas", role: "member", createdAt: "" });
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

  test("someone outside the sector is told who sees its coverage, without asking for it", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_tomas", server });
    const coverage = within(await screen.findByRole("region", { name: "Knowledge coverage" }));
    expect(
      await coverage.findByText("Shown to the sector's members and to whoever sees the workspace's usage."),
    ).toBeDefined();
    expect(server.calls.filter((call) => call.method === "getDecisionCoverage")).toEqual([]);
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
    // Archived, it takes no change: the switch says so and does not move, and the settings are gone.
    const toggle = screen.getByRole("switch", { name: "Print runs" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const block = within(screen.getByRole("region", { name: "Kill switch" }));
    expect(block.getByText("Archived")).toBeDefined();
    expect(block.queryByText("Running")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Settings" })).toBeNull());
  });

  test("the archive dialog says there is no way back", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const danger = within(await screen.findByRole("region", { name: "Archive or delete" }));
    await app.user.click(danger.getByRole("button", { name: "Archive sector" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Archive Shipping?" }));
    expect(dialog.getByText(/An archived sector can't be brought back\./)).toBeDefined();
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

  test("processes: a member who doesn't run the sector only reads them", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Processes");
    await tab.findByRole("article", { name: "Refund requests" });
    expect(tab.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  test("processes and decisions: someone outside the sector is told who sees them", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const processes = await openTab(app, "Processes");
    expect(
      await processes.findByText(
        "The sector's processes are shown to its members and the workspace's admins.",
      ),
    ).toBeDefined();
    expect(processes.queryByText("No processes yet")).toBeNull();
    const decisions = await openTab(app, "Decisions");
    expect(
      await decisions.findByText(
        "The sector's decisions are shown to its members and the workspace's admins.",
      ),
    ).toBeDefined();
    expect(decisions.queryByText("Nothing waits on a person") === null).toBe(true);
    expect(decisions.queryByText("Nothing settled yet.") === null).toBe(true);
  });

  test("decisions: revoking sector membership clears cached sector-only decisions", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Decisions");
    const pending = within(await tab.findByRole("list", { name: "Waiting on someone" }));
    expect(pending.getByRole("article", { name: "Can we print on recycled card?" })).toBeDefined();

    // Tomás is removed from the sector while Decisions is open.
    sectors.members = sectors.members.filter(
      (each) => !(each.sectorId === "sec_print" && each.userId === "usr_tomas"),
    );
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    await waitFor(() =>
      expect(tab.queryByRole("article", { name: "Can we print on recycled card?" }) === null).toBe(true),
    );
    expect(
      await tab.findByText("The sector's decisions are shown to its members and the workspace's admins."),
    ).toBeDefined();
    expect(tab.queryByText("Nothing settled yet.") === null).toBe(true);
  });

  test("decisions: revocation waits for a fresh response even if an earlier grant populated the outside cache", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Decisions");
    expect(
      await tab.findByText("The sector's decisions are shown to its members and the workspace's admins."),
    ).toBeDefined();

    // Grant membership on the server and refetch decisions BEFORE sector.updated updates membership,
    // so the sector-only decision is stored under the earlier "outside" scope.
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    await app.runtime.queryClient.invalidateQueries({
      predicate: (query) => query.queryKey.includes("listDecisions"),
    });
    expect(await tab.findByRole("article", { name: "Can we print on recycled card?" })).toBeDefined();

    // Now the grant's sector.updated arrives and switches the tab to the member scope.
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));
    expect(tab.getByRole("article", { name: "Can we print on recycled card?" })).toBeDefined();

    // Hold the post-revocation decisions fetch and revoke membership.
    const heldDecisions = server.hold("listDecisions");
    sectors.members = sectors.members.filter(
      (each) => !(each.sectorId === "sec_print" && each.userId === "usr_tomas"),
    );
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });

    // While the post-revocation decision request is still pending, cached sector-only rows must not show.
    await waitFor(() =>
      expect(tab.queryByRole("article", { name: "Can we print on recycled card?" }) === null).toBe(true),
    );
    heldDecisions.release();
    expect(
      await tab.findByText("The sector's decisions are shown to its members and the workspace's admins."),
    ).toBeDefined();
    expect(tab.queryByRole("article", { name: "Can we print on recycled card?" }) === null).toBe(true);
  });

  test("decisions: grant and revocation settling on another tab never reuse the earlier outside cache", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Decisions");
    expect(
      await tab.findByText("The sector's decisions are shown to its members and the workspace's admins."),
    ).toBeDefined();

    // Delayed grant notification: listDecisions resolves with the sector-only row while scope is still "outside".
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    await app.runtime.queryClient.invalidateQueries({
      predicate: (query) => query.queryKey.includes("listDecisions"),
    });
    expect(await tab.findByRole("article", { name: "Can we print on recycled card?" })).toBeDefined();

    // Switch away to Processes before the grant notification arrives, then let both grant and revocation settle.
    await openTab(app, "Processes");
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));

    sectors.members = sectors.members.filter(
      (each) => !(each.sectorId === "sec_print" && each.userId === "usr_tomas"),
    );
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));

    // Reopen Decisions while the post-revocation decision fetch is held pending.
    const heldDecisions = server.hold("listDecisions");
    const reopened = await openTab(app, "Decisions");
    expect(reopened.queryByRole("article", { name: "Can we print on recycled card?" }) === null).toBe(true);
    heldDecisions.release();
    expect(
      await reopened.findByText(
        "The sector's decisions are shown to its members and the workspace's admins.",
      ),
    ).toBeDefined();
    expect(reopened.queryByRole("article", { name: "Can we print on recycled card?" }) === null).toBe(true);
  });

  test("decisions: an outsider who owns an agent still sees its approval in the sector", async () => {
    const { server, sectors } = setup();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.ownerUserId = "usr_tomas";
    sectors.decisions.push({
      ...(sectors.decisions[0] as (typeof sectors.decisions)[number]),
      id: "dec_tomas_apr",
      kind: "action_approval",
      sectorId: "sec_print",
      title: "Send proof to customer",
      summary: "Tally asks to send the proof.",
      payload: { agentId: "agt_tally" },
    });
    const app = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const tab = await openTab(app, "Decisions");
    const pending = within(await tab.findByRole("list", { name: "Waiting on someone" }));
    expect(pending.getByRole("article", { name: "Send proof to customer" })).toBeDefined();
    // Sector-only decisions remain hidden from outsiders.
    expect(pending.queryByRole("article", { name: "Can we print on recycled card?" })).toBeNull();
  });

  test("overview: a failed membership check surfaces an error with Retry instead of Counting forever", async () => {
    const { server } = setup();
    server.force("listSectorMembers", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    const coverage = within(await screen.findByRole("region", { name: "Knowledge coverage" }));
    const retry = await coverage.findByRole("button", { name: "Retry" });
    expect(coverage.queryByText("Counting…") === null).toBe(true);
    await app.user.click(retry);
    expect(await coverage.findByText("10 decisions counted.")).toBeDefined();
  });

  test("processes: in an archived sector a paused one is not resumed", async () => {
    const { server, sectors } = setup();
    sectors.processes.push({
      ...sectors.processes[0],
      id: "proc_old",
      name: "Old orders",
      sectorId: "sec_wholesale",
      status: "paused",
    } as (typeof sectors.processes)[number]);
    const app = await renderApp({ path: `${LIST}/sec_wholesale`, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Processes");
    const old = within(await tab.findByRole("article", { name: "Old orders" }));
    expect(old.getByText("Paused")).toBeDefined();
    expect(old.queryByRole("button", { name: "Resume" })).toBeNull();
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
    const closed = within(await tab.findByRole("list", { name: "Settled" }));
    expect(tab.getByText("Newest raised first.")).toBeDefined();
    const invoices = within(closed.getByRole("article", { name: "Send the invoice batch" }));
    expect(invoices.getByText("Resolved")).toBeDefined();
    expect(invoices.getByText("Chose: approve")).toBeDefined();
    expect(tab.queryByText("Refund over the limit")).toBeNull();
  });

  test("decisions: more than a page waits behind Show more", async () => {
    const { server, sectors } = setup();
    for (let n = 1; n <= 25; n++) {
      const day = String(n).padStart(2, "0");
      sectors.decisions.push({
        ...(sectors.decisions[0] as (typeof sectors.decisions)[number]),
        id: `dec_q${day}`,
        title: `Question ${day}`,
        createdAt: `2026-10-${day}T09:00:00.000Z`,
      });
    }
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Decisions");
    const pending = within(await tab.findByRole("list", { name: "Waiting on someone" }));
    await pending.findByRole("article", { name: "Can we print on recycled card?" });
    expect(pending.getAllByRole("article").length).toBe(20);
    expect(pending.queryByRole("article", { name: "Question 01" })).toBeNull();
    await app.user.click(tab.getByRole("button", { name: "Show more" }));
    expect(await pending.findByRole("article", { name: "Question 01" })).toBeDefined();
    expect(pending.getAllByRole("article").length).toBe(26);
    expect(tab.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  test("decisions: nothing pending says so", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Decisions");
    expect(await tab.findByText("Nothing waits on a person")).toBeDefined();
    expect(await tab.findByText("Nothing settled yet.")).toBeDefined();
  });

  test("exception chat: the channels the sector owns, whatever their name, and why chat is for exceptions", async () => {
    const { server, sectors } = setup();
    const channel = (id: string, name: string) => ({
      id,
      workspaceId: WORKSPACE,
      name,
      topic: "",
      isGeneral: false,
      visibility: "public" as const,
      budgetPerMonthUsd: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    server.state.channels.push(
      channel("ch_urgent", "urgent-questions"),
      channel("ch_loose", "print-chatter"),
    );
    sectors.channelSectors.set("ch_urgent", "sec_print");
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Exception chat");
    expect(tab.getByText("Chat is for exceptions")).toBeDefined();
    const queue = within(await tab.findByRole("article", { name: "print-queue" }));
    expect(queue.getByRole("link").getAttribute("href")).toBe(`/workspace/${WORKSPACE}/channel/ch_print`);
    expect(tab.getByRole("article", { name: "urgent-questions" })).toBeDefined();
    // Named like the sector but not its own.
    expect(tab.queryByRole("article", { name: "print-chatter" })).toBeNull();
    expect(tab.queryByRole("article", { name: "general" })).toBeNull();
  });

  test("exception chat: a sector with no channel explains how to get one", async () => {
    const { server } = setup();
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    const tab = await openTab(app, "Exception chat");
    expect(await tab.findByText("No channel for this sector")).toBeDefined();
    expect(tab.getByText("A channel shows up here once it belongs to this sector.")).toBeDefined();
  });
});

describe("how a sector runs", () => {
  const grant = (resourceKind: "credential" | "runner", resourceId: string, mode: "read" | "use") => ({
    id: `grt_${resourceId}`,
    sectorId: "sec_print",
    resourceKind,
    resourceId,
    mode,
    createdAt: "",
    createdBy: "usr_ana",
    revokedAt: null,
  });

  test("the lead sets the model and the effort, and sees the credential and runner without changing them", async () => {
    const { server, sectors } = setup();
    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.executionProfile = { credentialId: "cred_print", runnerId: "rnr_studio", maxTokens: 4000 };
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    const profile = within(await screen.findByRole("region", { name: "How it runs" }));
    // The lead never gets a control the server would refuse.
    expect(profile.queryByRole("combobox", { name: /Credential/ }) === null).toBe(true);
    expect(profile.queryByRole("combobox", { name: /Runner/ }) === null).toBe(true);
    const summary = within(profile.getByLabelText("Credential and runner"));
    expect(summary.getByText("Studio Mac")).toBeDefined();
    // Only an admin may list the workspace's credentials: the lead is told one is set, never asks for the list.
    expect(summary.getByText("One granted to the sector")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "listCredentials")).toEqual([]);
    expect(profile.getByText("Only a workspace admin sets the credential and the runner.")).toBeDefined();

    await chooseOption(app, profile.getByRole("combobox", { name: /^Model/ }), "Claude Opus 5.5");
    await chooseOption(app, profile.getByRole("combobox", { name: /^Effort/ }), "High");
    await app.user.click(profile.getByRole("button", { name: "Save how it runs" }));
    await waitFor(() =>
      expect(print.executionProfile).toEqual({
        model: "claude-opus-5-5",
        effort: "high",
        maxTokens: 4000,
        credentialId: "cred_print",
        runnerId: "rnr_studio",
      }),
    );
    const sent = server.calls.find((call) => call.method === "updateSector")?.params.executionProfile;
    expect(sent).toEqual({ model: "claude-opus-5-5", effort: "high", maxTokens: 4000 });
  });

  test("an admin picks the credential and the runner among the ones granted to the sector to use", async () => {
    const { server, sectors } = setup();
    sectors.grants.push(
      grant("runner", "rnr_studio", "use"),
      grant("runner", "rnr_shed", "read"),
      grant("credential", "cred_print", "use"),
    );
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const profile = within(await screen.findByRole("region", { name: "How it runs" }));
    expect(profile.queryByText("Only a workspace admin sets the credential and the runner.") === null).toBe(
      true,
    );
    const runner = profile.getByRole("combobox", { name: /^Runner/ });
    await app.user.click(runner);
    // Granted only to read: the server would refuse it.
    expect(await screen.findByRole("option", { name: "None" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Shed box" }) === null).toBe(true);
    await app.user.click(await screen.findByRole("option", { name: "Studio Mac" }));
    await chooseOption(app, profile.getByRole("combobox", { name: /^Credential/ }), "cred_print");
    await app.user.click(profile.getByRole("button", { name: "Save how it runs" }));
    await waitFor(() =>
      expect(sectors.sectors[0]?.executionProfile).toEqual({
        credentialId: "cred_print",
        runnerId: "rnr_studio",
      }),
    );
    expect(server.calls.find((call) => call.method === "updateSector")?.params.executionProfile).toEqual({
      credentialId: "cred_print",
      runnerId: "rnr_studio",
    });
  });

  test("a runner revoked since its grant is never offered, and a saved one still shows so it can be cleared", async () => {
    const { server, sectors } = setup();
    const shed = server.runnerWork.runners.find((each) => each.id === "rnr_shed");
    if (shed === undefined) throw new Error("no Shed box");
    shed.revokedAt = "2026-11-01T00:00:00.000Z";
    sectors.grants.push(grant("runner", "rnr_studio", "use"), grant("runner", "rnr_shed", "use"));
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    let profile = within(await screen.findByRole("region", { name: "How it runs" }));
    await app.user.click(profile.getByRole("combobox", { name: /^Runner/ }));
    expect(await screen.findByRole("option", { name: "Studio Mac" })).toBeDefined();
    // The grant is live but the runner is not: the server would refuse it (`sector.not_granted`).
    expect(screen.queryByRole("option", { name: "Shed box" }) === null).toBe(true);
    app.unmount();

    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.executionProfile = { runnerId: "rnr_shed" };
    const again = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    profile = within(await screen.findByRole("region", { name: "How it runs" }));
    await waitFor(() =>
      expect(profile.getByRole("combobox", { name: /^Runner/ }).textContent).toContain("Shed box"),
    );
    await chooseOption(again, profile.getByRole("combobox", { name: /^Runner/ }), "None");
    await again.user.click(profile.getByRole("button", { name: "Save how it runs" }));
    await waitFor(() => expect(print.executionProfile).toEqual({}));
  });

  test("a member who is not the lead sees no profile to change", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    await screen.findByRole("heading", { level: 1, name: "Print" });
    await screen.findByRole("switch", { name: "Print runs" });
    expect(screen.queryByRole("region", { name: "How it runs" }) === null).toBe(true);
  });
});
