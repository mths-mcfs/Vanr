import { describe, expect, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, newTestRuntime, renderApp } from "../../../test/app.tsx";
import { AppProviders } from "../../app/context.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";
import { SettingsView } from "./Settings.tsx";

const LIST = `/workspace/${WORKSPACE}/sectors`;
const PRINT = `${LIST}/sec_print`;
const SETTINGS = `${PRINT}?view=settings`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

async function group(name: string) {
  const found = await waitFor(() => {
    const each = screen.queryByRole("list", { name }) ?? screen.queryByRole("group", { name });
    if (each === null || each.getAttribute("aria-busy") === "true") throw new Error(`No group named ${name}`);
    return each;
  });
  return within(found);
}

describe("a sector's page", () => {
  test("opens with the sector itself, and has no tabs", async () => {
    const { server } = setup();
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    expect(await screen.findByRole("heading", { level: 1, name: "Print" })).toBeDefined();
    expect(screen.getByText("Print jobs for the shops")).toBeDefined();
    expect((await screen.findByRole("switch", { name: "Running" })).getAttribute("aria-checked")).toBe(
      "true",
    );
    const main = within(screen.getByRole("main"));
    expect(main.queryByRole("tablist") === null).toBe(true);
    expect(main.queryByRole("tab") === null).toBe(true);
  });

  test("the kill switch pauses the sector with a reason, and resumes it", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const toggle = await screen.findByRole("switch", { name: "Running" });

    await app.user.click(toggle);
    const dialog = within(await screen.findByRole("dialog", { name: "Pause Print?" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Reason" }), "Paper shortage");
    await app.user.click(dialog.getByRole("button", { name: "Pause sector" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(server.calls.find((call) => call.method === "pauseSector")?.params.reason).toBe("Paper shortage");
    expect(await screen.findByText("Paper shortage")).toBeDefined();
    const paused = await screen.findByRole("switch", { name: "Paused" });
    expect(paused.getAttribute("aria-checked")).toBe("false");
    expect(sectors.sectors[0]?.status).toBe("paused");

    await app.user.click(paused);
    const resume = within(await screen.findByRole("alertdialog", { name: "Resume Print?" }));
    await app.user.click(resume.getByRole("button", { name: "Resume sector" }));
    const running = await screen.findByRole("switch", { name: "Running" });
    expect(running.getAttribute("aria-checked")).toBe("true");
    expect(sectors.sectors[0]?.status).toBe("active");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Running" })));
  });

  test("closing the pause dialog puts the focus back on the switch", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const toggle = await screen.findByRole("switch", { name: "Running" });
    toggle.focus();
    await app.user.keyboard(" ");
    await screen.findByRole("dialog", { name: "Pause Print?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  test("a pause without a reason sends none", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Running" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Pause Print?" }));
    await app.user.click(dialog.getByRole("button", { name: "Pause sector" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(server.calls.find((call) => call.method === "pauseSector")?.params.reason).toBeNull();
  });

  test("a paused sector says since when and why", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_support`, signedInAs: "usr_ana", server });
    expect((await screen.findByRole("switch", { name: "Paused" })).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByText("Refund storm")).toBeDefined();
  });

  test("the month's budget row shows the spend against the cap and opens its detail", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const budget = await screen.findByRole("link", { name: /November budget/ });
    expect(budget.getAttribute("href")).toBe(`${PRINT}?view=budget`);
    const meter = within(budget).getByRole("meter", { name: "November budget" });
    expect(meter.getAttribute("aria-valuenow")).toBe("50");
    expect(meter.getAttribute("aria-valuetext")).toBe("$50 of $200 spent");

    await app.user.click(budget);
    expect(app.address()).toBe(`${PRINT}?view=budget`);
    const detail = await group("November budget");
    expect(detail.getByText("Held by work in progress")).toBeDefined();
    expect(detail.getByText("$10")).toBeDefined();
    expect(detail.getByText("Left this month")).toBeDefined();
    expect(detail.getByText("$140")).toBeDefined();
    expect(detail.getByText("$200 a month")).toBeDefined();
    expect(screen.queryByRole("switch") === null).toBe(true);
    expect(screen.getByRole("link", { name: /Print jobs for the shops/ }).getAttribute("href")).toBe(PRINT);

    app.runtime.router.history.back();
    expect(await screen.findByRole("switch", { name: "Running" })).toBeDefined();
    expect(app.address()).toBe(PRINT);
  });

  test("a member sees no spend, cannot pause the sector and has no settings to open", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_shipping", userId: "usr_tomas", role: "member", createdAt: "" });
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_tomas", server });
    await screen.findByRole("heading", { level: 1, name: "Shipping" });
    expect(screen.getByRole("switch", { name: "Running" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("link", { name: /budget/ }) === null).toBe(true);
    expect(await screen.findByRole("link", { name: "What it may use" })).toBeDefined();
    expect(within(screen.getByRole("main")).queryByRole("link", { name: "Settings" }) === null).toBe(true);
  });

  test("the people row shows who is in the sector and opens them", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const people = await screen.findByRole("link", { name: /People/ });
    await within(people).findByRole("img", { name: "Íris Valença, Jonas Lind" });
    await app.user.click(people);
    expect(app.address()).toBe(`${PRINT}?view=people`);
    expect((await group("People")).getByText("Jonas Lind")).toBeDefined();
  });

  test("someone outside the sector has no people, access or settings rows", async () => {
    const { server } = setup();
    await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    await screen.findByRole("heading", { level: 1, name: "Print" });
    expect(
      await screen.findByText("The sector's processes are shown to its members and the workspace's admins."),
    ).toBeDefined();
    expect(screen.queryByRole("link", { name: /People/ }) === null).toBe(true);
    expect(screen.queryByRole("link", { name: "What it may use" }) === null).toBe(true);
    expect(within(screen.getByRole("main")).queryByRole("link", { name: "Settings" }) === null).toBe(true);
  });

  test("a failed membership check says so, with a retry", async () => {
    const { server } = setup();
    server.force("listSectorMembers", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    // The frame's waiting list reads the same memberships and has its own retry; this one is the page's.
    const main = within(await screen.findByRole("main"));
    const retry = await main.findByRole("button", { name: "Retry" });
    await app.user.click(retry);
    expect(await main.findByRole("link", { name: "Settings" })).toBeDefined();
    expect(main.queryByRole("button", { name: "Retry" }) === null).toBe(true);
  });

  test("an obsolete ?view=chat address falls back to the main sector page with no chat row", async () => {
    const { server } = setup();
    await renderApp({ path: `${PRINT}?view=chat`, signedInAs: "usr_ana", server });
    expect(await screen.findByRole("heading", { level: 1, name: "Print" })).toBeDefined();
    expect(await screen.findByRole("switch", { name: "Running" })).toBeDefined();
    expect(await group("Processes")).toBeDefined();
    expect(await screen.findByRole("link", { name: /People/ })).toBeDefined();
    expect(screen.queryByRole("link", { name: /Exception chat/ }) === null).toBe(true);
    expect(screen.queryByText(/Exception chat/) === null).toBe(true);
  });

  test("a sector that does not exist says so", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_nope`, signedInAs: "usr_ana", server });
    expect(await screen.findByText("This sector could not be loaded")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Sector" })).toBeDefined();
  });
});

describe("a sector's processes", () => {
  test("each row says when it runs and how it last went; one that waits on a person opens the decision", async () => {
    const { server } = setup();
    server.work.routines.push(
      server.work.routine(WORKSPACE, {
        id: "rtn_quotes",
        name: "Quotes watcher",
        agentId: null,
        createdBy: "usr_ana",
        prompt: "",
        trigger: { kind: "webhook" },
        target: { kind: "process", processId: "proc_refunds", inputMapping: {} },
        active: true,
      }),
    );
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const processes = await group("Processes");
    const refunds = await processes.findByRole("link", { name: /Refund requests/ });
    await within(refunds).findByText("waits for you");
    expect(refunds.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/decisions/dec_card`);
    expect(within(refunds).getByText("When its web address is called")).toBeDefined();

    const quotes = processes.getByRole("link", { name: /Quotes/ });
    expect(within(quotes).getByText("Not published yet")).toBeDefined();
    expect(within(quotes).getByText("draft")).toBeDefined();
    expect(quotes.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/processes/proc_quotes`);
    expect(processes.queryByText("Ticket triage") === null).toBe(true);
    expect(processes.queryByRole("button") === null).toBe(true);
  });

  test("a process that ran says when, and one no routine starts runs when someone starts it", async () => {
    const { server, sectors } = setup();
    sectors.runs = [
      {
        ...(sectors.runs[0] as (typeof sectors.runs)[number]),
        status: "succeeded",
        wait: null,
        finishedAt: "2026-11-10T09:00:00.000Z",
      },
    ];
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const refunds = await (await group("Processes")).findByRole("link", { name: /Refund requests/ });
    await within(refunds).findByText(/^ran /);
    expect(within(refunds).getByText("When someone starts it")).toBeDefined();
    expect(refunds.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/processes/proc_refunds`);
  });

  test("in an archived sector a paused process says so", async () => {
    const { server, sectors } = setup();
    sectors.processes.push({
      ...sectors.processes[0],
      id: "proc_old",
      name: "Old orders",
      sectorId: "sec_wholesale",
      status: "paused",
    } as (typeof sectors.processes)[number]);
    await renderApp({ path: `${LIST}/sec_wholesale`, signedInAs: "usr_ana", server });
    const old = await (await group("Processes")).findByRole("link", { name: /Old orders/ });
    expect(within(old).getByText("paused")).toBeDefined();
    expect(screen.getByText("This sector is archived: it keeps its history and runs nothing.")).toBeDefined();
  });

  test("a sector with no processes says how to get one", async () => {
    const { server } = setup();
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    expect(await screen.findByText(/No processes yet\./)).toBeDefined();
    expect(screen.getByRole("link", { name: "Open processes" })).toBeDefined();
  });
});

describe("a sector's knowledge", () => {
  test("its pages, policies first, then the bases they hold", async () => {
    const { server } = setup();
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const knowledge = await group("Knowledge");
    const base = await knowledge.findByRole("link", { name: /Paper stock/ });
    const titles = knowledge.getAllByRole("link").map((each) => each.textContent ?? "");
    expect(titles.map((title) => title.split(/Official|Draft|Base/)[0])).toEqual([
      "Discount policy",
      "Paper suppliers",
      "Paper stock",
    ]);
    const policy = knowledge.getByRole("link", { name: /Discount policy/ });
    expect(within(policy).getByText("Official policy")).toBeDefined();
    expect(policy.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/wiki/discount-policy`);
    expect(
      within(knowledge.getByRole("link", { name: /Paper suppliers/ })).getByText("Draft page"),
    ).toBeDefined();
    expect(within(base).getByText("Base with 42 rows")).toBeDefined();
    expect(base.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/bases/base_stock`);
  });

  test("an official policy with a draft revision in review says so with its pinned official version", async () => {
    const { server, sectors } = setup();
    const policy = sectors.pages.find((each) => each.slug === "discount-policy");
    if (policy !== undefined) {
      policy.docStatus = "draft";
      policy.officialVersion = 1;
    }
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const knowledge = await group("Knowledge");
    const row = await knowledge.findByRole("link", { name: /Discount policy/ });
    expect(within(row).getByText("Policy in review (official v1)")).toBeDefined();
  });

  test("shows sector bases even when the sector has no wiki pages and avoids flashing empty while loading", async () => {
    const { server, sectors } = setup();
    const heldBases = server.hold("listBases");
    sectors.bases.push(
      {
        id: "base_shipping_rates",
        createdBy: { type: "person", id: "usr_ana" },
        icon: null,
        kind: "database",
        page: null,
        rowCount: 7,
        sectorId: "sec_shipping",
        tableId: "tbl_shipping_rates",
        title: "Shipping rates",
        updatedAt: "2026-11-10T09:00:00.000Z",
      },
      {
        id: "base_other_sector",
        createdBy: { type: "person", id: "usr_ana" },
        icon: null,
        kind: "database",
        page: null,
        rowCount: 3,
        sectorId: "sec_print",
        tableId: "tbl_other",
        title: "Press log",
        updatedAt: "2026-11-10T09:00:00.000Z",
      },
    );
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Knowledge" }).getAttribute("aria-busy")).toBe("true"),
    );
    expect(screen.queryByText(/No pages belong to this sector yet\./)).toBeNull();
    heldBases.release();

    const knowledge = await group("Knowledge");
    const shippingBase = await knowledge.findByRole("link", { name: /Shipping rates/ });
    expect(within(shippingBase).getByText("Base with 7 rows")).toBeDefined();
    expect(shippingBase.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/bases/base_shipping_rates`);
    expect(knowledge.queryByText("Press log")).toBeNull();
    expect(screen.queryByText(/No pages belong to this sector yet\./)).toBeNull();
  });

  test("deduplicates a base both owned by the sector and embedded on a sector wiki page", async () => {
    const { server, sectors } = setup();
    const stock = sectors.bases.find((each) => each.id === "base_stock");
    if (stock === undefined) throw new Error("missing base_stock");
    stock.sectorId = "sec_print";
    await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    const knowledge = await group("Knowledge");
    expect(await knowledge.findAllByRole("link", { name: /Paper stock/ })).toHaveLength(1);
  });

  test("shows empty knowledge note only after bases finish loading with no pages or sector bases", async () => {
    const { server } = setup();
    const heldBases = server.hold("listBases");
    await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Knowledge" }).getAttribute("aria-busy")).toBe("true"),
    );
    expect(screen.queryByText(/No pages belong to this sector yet\./)).toBeNull();
    heldBases.release();
    expect(await screen.findByText(/No pages belong to this sector yet\./)).toBeDefined();
  });

  test("shows a retryable error instead of empty when listBases fails on a sector with no wiki pages", async () => {
    const { server, sectors } = setup();
    const baseStock = sectors.bases[0];
    if (baseStock === undefined) throw new Error("missing base_stock");
    sectors.bases.push({
      ...baseStock,
      id: "base_shipping_retry",
      page: null,
      sectorId: "sec_shipping",
      tableId: "tbl_shipping_retry",
      title: "Shipping ledger",
    });
    server.force("listBases", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: `${LIST}/sec_shipping`, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The sector's bases could not be loaded")).toBeDefined();
    expect(screen.queryByText(/No pages belong to this sector yet\./)).toBeNull();
    const knowledge = within(screen.getByRole("main"));
    await app.user.click(knowledge.getByRole("button", { name: "Retry" }));
    expect(await (await group("Knowledge")).findByRole("link", { name: /Shipping ledger/ })).toBeDefined();
  });
});

describe("a sector's settings", () => {
  test("open from their row, at their own address", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await app.user.click(await within(screen.getByRole("main")).findByRole("link", { name: "Settings" }));
    expect(app.address()).toBe(SETTINGS);
    expect(await screen.findByRole("form", { name: "Settings" })).toBeDefined();
  });

  test("the lead renames the sector but sets no budget and archives nothing", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_iris", server });
    const settings = within(await screen.findByRole("form", { name: "Settings" }));
    expect(settings.queryByRole("textbox", { name: "Monthly cap (USD)" }) === null).toBe(true);
    expect(screen.queryByRole("group", { name: "Archive or delete" }) === null).toBe(true);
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

  test("a change from elsewhere keeps what is being typed", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_iris", server });
    const settings = within(await screen.findByRole("form", { name: "Settings" }));
    const name = settings.getByRole("textbox", { name: /Name/ });
    await app.user.clear(name);
    await app.user.type(name, "Printing");
    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.description = "Print jobs and proofs";
    server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    await waitFor(() =>
      expect((settings.getByRole("textbox", { name: /What it is for/ }) as HTMLTextAreaElement).value).toBe(
        "Print jobs and proofs",
      ),
    );
    expect((settings.getByRole("textbox", { name: /Name/ }) as HTMLInputElement).value).toBe("Printing");
  });

  test("an admin changes the cap", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const settings = within(await screen.findByRole("form", { name: "Settings" }));
    const cap = settings.getByRole("textbox", { name: "Monthly cap (USD)" });
    expect((cap as HTMLInputElement).value).toBe("200");
    await app.user.clear(cap);
    await app.user.click(settings.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sectors.sectors[0]?.budgetPerMonthUsd).toBeNull());
  });

  test("their address shows the sector itself to someone who may not change it", async () => {
    const { server, sectors } = setup();
    sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" });
    await renderApp({ path: SETTINGS, signedInAs: "usr_tomas", server });
    expect(await screen.findByRole("switch", { name: "Running" })).toBeDefined();
    expect(screen.queryByRole("form", { name: "Settings" }) === null).toBe(true);
    expect(screen.queryByRole("form", { name: "How it runs" }) === null).toBe(true);
  });

  test("deleting a sector with history offers to archive it instead", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const danger = await group("Archive or delete");
    await app.user.click(danger.getByRole("button", { name: "Delete sector" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Print?" }));
    await app.user.click(confirm.getByRole("button", { name: "Delete sector" }));
    expect(await danger.findByText("This sector has history")).toBeDefined();
    expect(danger.getByRole("button", { name: "Delete sector" }).hasAttribute("disabled")).toBe(true);
    expect(app.address()).toBe(SETTINGS);

    await app.user.click(danger.getAllByRole("button", { name: "Archive sector" })[0] as HTMLElement);
    const archive = within(await screen.findByRole("alertdialog", { name: "Archive Print?" }));
    await app.user.click(archive.getByRole("button", { name: "Archive sector" }));
    expect(
      await screen.findByText("This sector is archived: it keeps its history and runs nothing."),
    ).toBeDefined();
    expect(sectors.sectors[0]?.archivedAt).not.toBeNull();
    const toggle = await screen.findByRole("switch", { name: "Archived" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("form", { name: "Settings" }) === null).toBe(true);
    expect(within(screen.getByRole("main")).queryByRole("link", { name: "Settings" }) === null).toBe(true);
  });

  test("the archive dialog says there is no way back", async () => {
    const { server } = setup();
    const app = await renderApp({
      path: `${LIST}/sec_shipping?view=settings`,
      signedInAs: "usr_ana",
      server,
    });
    const danger = await group("Archive or delete");
    await app.user.click(danger.getByRole("button", { name: "Archive sector" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Archive Shipping?" }));
    expect(dialog.getByText(/An archived sector can't be brought back\./)).toBeDefined();
  });

  test("a sector with no history is deleted and the hub opens", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({
      path: `${LIST}/sec_shipping?view=settings`,
      signedInAs: "usr_ana",
      server,
    });
    const danger = await group("Archive or delete");
    await app.user.click(danger.getByRole("button", { name: "Delete sector" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Shipping?" }));
    await app.user.click(confirm.getByRole("button", { name: "Delete sector" }));
    await waitFor(() => expect(app.address()).toBe(LIST));
    expect(sectors.sectors.some((row) => row.id === "sec_shipping")).toBe(false);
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

  test("the lead sets the model and the effort, and sees credential, runner and concurrency without changing them", async () => {
    const { server, sectors } = setup();
    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.executionProfile = {
      credentialId: "cred_print",
      runnerId: "rnr_studio",
      maxTokens: 4000,
      maxConcurrency: 12,
    };
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_iris", server });
    const profile = within(await screen.findByRole("form", { name: "How it runs" }));
    // The lead never gets a control the server would refuse.
    expect(profile.queryByRole("combobox", { name: /Credential/ }) === null).toBe(true);
    expect(profile.queryByRole("combobox", { name: /Runner/ }) === null).toBe(true);
    expect(profile.queryByRole("textbox", { name: /Max parallel subagents/ }) === null).toBe(true);
    const summary = within(profile.getByLabelText("Credential, runner and concurrency"));
    expect(await summary.findByText("Studio Mac")).toBeDefined();
    // Only an admin may list the workspace's credentials: the lead is told one is set, never asks for the list.
    expect(summary.getByText("One granted to the sector")).toBeDefined();
    expect(summary.getByText("12")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "listCredentials")).toEqual([]);
    expect(
      profile.getByText("Only a workspace admin sets the credential, runner and concurrency limit."),
    ).toBeDefined();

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
        maxConcurrency: 12,
      }),
    );
    const sent = server.calls.find((call) => call.method === "updateSector")?.params.executionProfile;
    expect(sent).toEqual({ model: "claude-opus-5-5", effort: "high", maxTokens: 4000 });
  });

  test("the lead sees the default concurrency when unset", async () => {
    const { server } = setup();
    await renderApp({ path: SETTINGS, signedInAs: "usr_iris", server });
    const profile = within(await screen.findByRole("form", { name: "How it runs" }));
    const summary = within(profile.getByLabelText("Credential, runner and concurrency"));
    expect(summary.getByText("Default (8)")).toBeDefined();
  });

  test("an admin picks the credential and the runner among the ones granted to the sector to use", async () => {
    const { server, sectors } = setup();
    server.agentWork.credentials.push({
      id: "cred_print",
      workspaceId: WORKSPACE,
      label: "Print key",
      provider: "anthropic",
      keyPreview: "sk-p…1234",
      createdAt: "2026-11-01T00:00:00.000Z",
      revokedAt: null,
    });
    sectors.grants.push(
      grant("runner", "rnr_studio", "use"),
      grant("runner", "rnr_shed", "read"),
      grant("credential", "cred_print", "use"),
    );
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const profile = within(await screen.findByRole("form", { name: "How it runs" }));
    expect(
      profile.queryByText("Only a workspace admin sets the credential, runner and concurrency limit.") ===
        null,
    ).toBe(true);
    const runner = profile.getByRole("combobox", { name: /^Runner/ });
    await app.user.click(runner);
    expect(await screen.findByRole("option", { name: "None" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Shed box" }) === null).toBe(true);
    await app.user.click(await screen.findByRole("option", { name: "Studio Mac" }));
    await chooseOption(app, profile.getByRole("combobox", { name: /^Credential/ }), "Print key");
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

  test("sector model choices filter by workspace and selected credential without leaking other workspaces", async () => {
    const { server, sectors } = setup();
    server.agentWork.credentials.push(
      {
        id: "cred_ollama_here",
        workspaceId: WORKSPACE,
        label: "Birchwood Ollama",
        provider: "custom",
        keyPreview: "none",
        baseUrl: "http://localhost:11434/v1",
        customModels: [{ id: "llama3.2", label: "Llama 3.2" }],
        createdAt: "2026-11-01T00:00:00.000Z",
        revokedAt: null,
      },
      {
        id: "cred_ollama_other",
        workspaceId: "workspace_nightshift",
        label: "Other Ollama",
        provider: "custom",
        keyPreview: "none",
        baseUrl: "http://localhost:11434/v1",
        customModels: [{ id: "secret-other-model", label: "Secret Other Model" }],
        createdAt: "2026-11-01T00:00:00.000Z",
        revokedAt: null,
      },
    );
    sectors.grants.push(grant("credential", "cred_ollama_here", "use"));
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const profile = within(await screen.findByRole("form", { name: "How it runs" }));

    // Without a selected or primary credential, custom models are excluded so saves never fail with 400.
    await app.user.click(profile.getByRole("combobox", { name: /^Model/ }));
    expect(await screen.findByRole("option", { name: "Claude Opus 5.5" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Llama 3.2" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Secret Other Model" })).toBeNull();
    await app.user.keyboard("{Escape}");

    await chooseOption(app, profile.getByRole("combobox", { name: /^Credential/ }), "Birchwood Ollama");
    await waitFor(() =>
      expect(
        server.calls.some(
          (call) =>
            call.method === "listModels" &&
            call.params.workspaceId === WORKSPACE &&
            call.params.credentialId === "cred_ollama_here",
        ),
      ).toBe(true),
    );
    await app.user.click(profile.getByRole("combobox", { name: /^Model/ }));
    expect(await screen.findByRole("option", { name: "Llama 3.2" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Claude Opus 5.5" })).toBeNull();
    await app.user.click(screen.getByRole("option", { name: "Llama 3.2" }));
    await app.user.click(profile.getByRole("button", { name: "Save how it runs" }));
    await waitFor(() =>
      expect(sectors.sectors[0]?.executionProfile).toEqual({
        credentialId: "cred_ollama_here",
        model: "llama3.2",
      }),
    );
    expect(
      server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.executionProfile,
    ).toEqual({
      credentialId: "cred_ollama_here",
      model: "llama3.2",
    });
  });

  test("a runner revoked since its grant is never offered, and a saved one still shows so it can be cleared", async () => {
    const { server, sectors } = setup();
    const shed = server.runnerWork.runners.find((each) => each.id === "rnr_shed");
    if (shed === undefined) throw new Error("no Shed box");
    shed.revokedAt = "2026-11-01T00:00:00.000Z";
    sectors.grants.push(grant("runner", "rnr_studio", "use"), grant("runner", "rnr_shed", "use"));
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    let profile = within(await screen.findByRole("form", { name: "How it runs" }));
    await app.user.click(profile.getByRole("combobox", { name: /^Runner/ }));
    expect(await screen.findByRole("option", { name: "Studio Mac" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Shed box" }) === null).toBe(true);
    app.unmount();

    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.executionProfile = { runnerId: "rnr_shed" };
    const again = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    profile = within(await screen.findByRole("form", { name: "How it runs" }));
    await waitFor(() =>
      expect(profile.getByRole("combobox", { name: /^Runner/ }).textContent).toContain("Shed box"),
    );
    await chooseOption(again, profile.getByRole("combobox", { name: /^Runner/ }), "None");
    await again.user.click(profile.getByRole("button", { name: "Save how it runs" }));
    await waitFor(() => expect(print.executionProfile).toEqual({}));
  });

  test("an admin sets, preserves, validates, and clears max parallel subagents", async () => {
    const { server, sectors } = setup();
    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const profile = within(await screen.findByRole("form", { name: "How it runs" }));
    const field = profile.getByRole("textbox", { name: "Max parallel subagents" });
    const save = () => profile.getByRole("button", { name: "Save how it runs" });
    expect((field as HTMLInputElement).value).toBe("");
    expect(save().hasAttribute("disabled")).toBe(true);

    await app.user.type(field, "51");
    expect(profile.getByText("Write a whole number from 1 to 50, or leave it blank.")).toBeDefined();
    expect(save().hasAttribute("disabled")).toBe(true);

    await app.user.clear(field);
    await app.user.type(field, "16");
    await app.user.click(save());
    await waitFor(() => expect(print.executionProfile).toEqual({ maxConcurrency: 16 }));
    expect(
      server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.executionProfile,
    ).toEqual({ maxConcurrency: 16 });

    await chooseOption(app, profile.getByRole("combobox", { name: /^Effort/ }), "High");
    await app.user.click(save());
    await waitFor(() => expect(print.executionProfile).toEqual({ effort: "high", maxConcurrency: 16 }));
    expect(
      server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.executionProfile,
    ).toEqual({ effort: "high" });

    await app.user.clear(field);
    await app.user.click(save());
    await waitFor(() => expect(print.executionProfile).toEqual({ effort: "high" }));
    expect(
      server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.executionProfile,
    ).toEqual({ effort: "high", maxConcurrency: null });
  });
});

describe("a sector's projects", () => {
  test("lists visible sector projects with visibility and open count, navigates on click, and keeps no tabs in main", async () => {
    const { server } = setup();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue !== undefined) {
      issue.projectId = "prj_catalogue";
      issue.columnId = "col_prj_catalogue_todo";
    }
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });

    const projects = await group("Projects");
    const catalogue = await projects.findByRole("link", { name: /Spring catalogue/ });
    expect(catalogue.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/projects/prj_catalogue`);
    expect(within(catalogue).getByText("Workspace")).toBeDefined();
    expect(within(catalogue).getByText("1 open")).toBeDefined();

    const main = within(screen.getByRole("main"));
    expect(main.queryByRole("tablist") === null).toBe(true);
    expect(main.queryByRole("tab") === null).toBe(true);

    await app.user.click(catalogue);
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(app.address()).toBe(`/workspace/${WORKSPACE}/projects/prj_catalogue`);
  });

  test("creates a project pre-bound to the sector with D1 sector visibility", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });

    const projects = await group("Projects");
    await app.user.click(projects.getByRole("button", { name: "New project" }));

    const dialog = await screen.findByRole("dialog", { name: "New project" });
    expect(within(dialog).getByRole("combobox", { name: "Sector" }).textContent).toBe("Print");
    expect(within(dialog).getByRole("combobox", { name: "Visibility" }).textContent).toBe("Sector");

    await app.user.type(within(dialog).getByRole("textbox", { name: /Name/ }), "Press upgrade");
    await app.user.click(within(dialog).getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await screen.findByRole("heading", { level: 1, name: "Press upgrade" });
    const created = server.work.projects.find((each) => each.name === "Press upgrade");
    expect(created).toBeDefined();
    expect(created?.sectorId).toBe("sec_print");
    expect(created?.visibility).toBe("sector");
    expect(app.address()).toBe(`/workspace/${WORKSPACE}/projects/${created?.id}`);
  });

  test("outsiders and archived sectors do not see the New project action", async () => {
    const { server } = setup();
    const outsider = await renderApp({ path: PRINT, signedInAs: "usr_tomas", server });
    const outsiderProjects = await group("Projects");
    expect(outsiderProjects.queryByRole("button", { name: "New project" }) === null).toBe(true);
    outsider.unmount();

    await renderApp({ path: `${LIST}/sec_wholesale`, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No projects linked to this sector yet.")).toBeDefined();
    expect(within(screen.getByRole("main")).queryByRole("button", { name: "New project" }) === null).toBe(
      true,
    );
  });

  test("S8: closes the open New project dialog if the sector is archived mid-session", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });

    const projects = await group("Projects");
    await app.user.click(projects.getByRole("button", { name: "New project" }));
    await screen.findByRole("dialog", { name: "New project" });

    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("Expected Print sector");
    print.archivedAt = "2026-11-15T12:00:00.000Z";
    await act(async () => {
      server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    });

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(within(screen.getByRole("main")).queryByRole("button", { name: "New project" }) === null).toBe(
      true,
    );
  });
});

describe("a sector's execution policy", () => {
  const initialBrowser = {
    level: "strict" as const,
    sites: [{ pattern: "docs.example.com", access: "read" as const }],
  };

  function seedPrintPolicy(sectors: FakeSectors, policy: (typeof sectors.sectors)[number]["policy"]) {
    const print = sectors.sectors[0];
    if (print === undefined) throw new Error("no Print");
    print.policy = policy;
    return print;
  }

  test("an admin edits requireSandbox, commands, and secretAllowlist while preserving browser policy across reload", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, { browser: initialBrowser });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("form", { name: "Execution policy" }));

    const sandbox = form.getByRole("switch", { name: "Require sandbox" });
    expect(sandbox.getAttribute("aria-checked")).toBe("false");
    expect(form.getByRole("button", { name: "Save policy" }).hasAttribute("disabled")).toBe(true);

    await app.user.click(sandbox);
    await chooseOption(app, form.getByRole("combobox", { name: /^Command approval/ }), "Manual");

    const prefix = form.getByRole("textbox", { name: /^Starts with/ });
    await app.user.type(prefix, "  git push  ");
    await chooseOption(app, form.getByRole("combobox", { name: /^Then/ }), "Deny");
    expect(form.getByText("Add or clear the pending command rule before saving.")).toBeDefined();
    expect(form.getByRole("button", { name: "Save policy" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(form.getByRole("button", { name: "Add rule" }));
    expect(form.queryByText("Add or clear the pending command rule before saving.")).toBeNull();

    await chooseOption(app, form.getByRole("combobox", { name: /^Applies to/ }), "Folder or file");
    await app.user.type(prefix, "dist/release");
    await chooseOption(app, form.getByRole("combobox", { name: /^Then/ }), "Ask");
    await app.user.click(prefix);
    await app.user.keyboard("{Enter}");
    expect(within(form.getByRole("list", { name: "Command rules" })).getAllByRole("listitem")).toHaveLength(
      2,
    );

    const secrets = form.getByRole("textbox", { name: /^Allowed secrets/ });
    await app.user.type(secrets, "GH_TOKEN\nSTRIPE_API_KEY");
    await app.user.click(form.getByRole("button", { name: "Save policy" }));

    const expected = {
      browser: initialBrowser,
      requireSandbox: true,
      commands: {
        mode: "manual" as const,
        rules: [
          { kind: "command" as const, prefix: "git push", action: "deny" as const },
          { kind: "path" as const, prefix: "dist/release", action: "ask" as const },
        ],
      },
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
    };
    await waitFor(() => expect(print.policy).toEqual(expected));
    expect(server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.policy).toEqual(
      expected,
    );
    app.unmount();

    await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const reloaded = within(await screen.findByRole("form", { name: "Execution policy" }));
    expect(reloaded.getByRole("switch", { name: "Require sandbox" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(reloaded.getByRole("combobox", { name: /^Command approval/ }).textContent).toContain("Manual");
    const list = within(reloaded.getByRole("list", { name: "Command rules" }));
    expect(list.getByText("git push")).toBeDefined();
    expect(list.getByText("dist/release")).toBeDefined();
    expect((reloaded.getByRole("textbox", { name: /^Allowed secrets/ }) as HTMLTextAreaElement).value).toBe(
      "GH_TOKEN\nSTRIPE_API_KEY",
    );
  });

  test("preserves concurrent updates to policy.browser and clears optional fields when reset", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {
      browser: initialBrowser,
      requireSandbox: true,
      commands: { mode: "auto", rules: [{ kind: "command", prefix: "npm test", action: "allow" }] },
      secretAllowlist: ["GH_TOKEN"],
    });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("form", { name: "Execution policy" }));

    const secrets = form.getByRole("textbox", { name: /^Allowed secrets/ });
    await app.user.clear(secrets);
    await app.user.type(secrets, "NEW_TOKEN");

    const updatedBrowser = {
      level: "free" as const,
      sites: [{ pattern: "app.example.com", access: "write" as const }],
    };
    const sectorGetsBefore = server.calls.filter((call) => call.method === "getSector").length;
    print.policy = { ...print.policy, browser: updatedBrowser };
    await act(async () => {
      server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    });
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "getSector").length).toBeGreaterThan(
        sectorGetsBefore,
      ),
    );
    await app.user.click(form.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(print.policy.secretAllowlist).toEqual(["NEW_TOKEN"]));
    expect(print.policy.browser).toEqual(updatedBrowser);

    await app.user.click(form.getByRole("switch", { name: "Require sandbox" }));
    await chooseOption(app, form.getByRole("combobox", { name: /^Command approval/ }), "Runner default");
    expect(form.getByText("Saving with Runner default removes 1 command rule.")).toBeDefined();
    await app.user.clear(form.getByRole("textbox", { name: /^Allowed secrets/ }));
    await app.user.click(form.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(print.policy).toEqual({ browser: updatedBrowser }));
  });

  test("blocks saving when a command rule is typed but not added", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {});
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("form", { name: "Execution policy" }));

    await chooseOption(app, form.getByRole("combobox", { name: /^Command approval/ }), "Auto");
    await app.user.type(form.getByRole("textbox", { name: /^Starts with/ }), "git push");
    await chooseOption(app, form.getByRole("combobox", { name: /^Then/ }), "Deny");

    expect(form.getByText("Add or clear the pending command rule before saving.")).toBeDefined();
    expect(form.getByRole("button", { name: "Save policy" }).hasAttribute("disabled")).toBe(true);
    expect(print.policy).toEqual({});

    await app.user.click(form.getByRole("button", { name: "Add rule" }));
    expect(form.queryByText("Add or clear the pending command rule before saving.")).toBeNull();
    expect(form.getByRole("button", { name: "Save policy" }).hasAttribute("disabled")).toBe(false);
    await app.user.click(form.getByRole("button", { name: "Save policy" }));
    await waitFor(() =>
      expect(print.policy).toEqual({
        commands: { mode: "auto", rules: [{ kind: "command", prefix: "git push", action: "deny" }] },
      }),
    );
  });

  test("keeps the draft and shows an error when saving policy fails", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {});
    server.force("updateSector", { kind: "error", status: 500, code: "internal" }, 1);
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("form", { name: "Execution policy" }));

    await app.user.type(form.getByRole("textbox", { name: /^Allowed secrets/ }), "API_KEY");
    await app.user.click(form.getByRole("button", { name: "Save policy" }));

    expect(await form.findByText("The server ran into a problem. Try again.")).toBeDefined();
    expect((form.getByRole("textbox", { name: /^Allowed secrets/ }) as HTMLTextAreaElement).value).toBe(
      "API_KEY",
    );
    expect(print.policy).toEqual({});
  });

  test("validates command rule prefix, duplicates, rule limit, and secret allowlist entries", async () => {
    const { server, sectors } = setup();
    const rules = Array.from({ length: 100 }, (_, i) => ({
      kind: "command" as const,
      prefix: `cmd-${i}`,
      action: "ask" as const,
    }));
    seedPrintPolicy(sectors, { commands: { mode: "auto", rules } });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const form = within(await screen.findByRole("form", { name: "Execution policy" }));

    expect(form.getByText("Up to 100 command rules.")).toBeDefined();
    const prefix = form.getByRole("textbox", { name: /^Starts with/ });
    fireEvent.change(prefix, { target: { value: "cmd-0" } });
    expect(form.getByText("A rule for this kind and prefix already exists.")).toBeDefined();
    expect(form.getByRole("button", { name: "Add rule" }).hasAttribute("disabled")).toBe(true);

    await chooseOption(app, form.getByRole("combobox", { name: /^Applies to/ }), "Folder or file");
    expect(form.queryByText("A rule for this kind and prefix already exists.")).toBeNull();
    expect(form.getByRole("button", { name: "Add rule" }).hasAttribute("disabled")).toBe(true);

    await app.user.click(form.getByRole("button", { name: "Remove the rule cmd-99" }));
    expect(form.queryByText("Up to 100 command rules.")).toBeNull();
    expect(form.getByRole("button", { name: "Add rule" }).hasAttribute("disabled")).toBe(false);

    fireEvent.change(prefix, { target: { value: "a".repeat(301) } });
    expect(form.getByText("Keep the prefix to 300 characters or fewer.")).toBeDefined();
    expect(form.getByRole("button", { name: "Add rule" }).hasAttribute("disabled")).toBe(true);

    fireEvent.change(prefix, { target: { value: "echo\0boom" } });
    expect(form.getByText("Write the prefix on a single line without control characters.")).toBeDefined();
    expect(form.getByRole("button", { name: "Add rule" }).hasAttribute("disabled")).toBe(true);

    const secrets = form.getByRole("textbox", { name: /^Allowed secrets/ });
    const save = () => form.getByRole("button", { name: "Save policy" });
    for (const [value, message] of [
      ["API_KEY\n API_KEY ", "Duplicate secret name: API_KEY."],
      ["S".repeat(201), "Each secret name must be 200 characters or fewer."],
      [Array.from({ length: 201 }, (_, i) => `SECRET_${i}`).join("\n"), "Up to 200 allowed secrets."],
    ] as const) {
      fireEvent.change(secrets, { target: { value } });
      expect(form.getByText(message)).toBeDefined();
      expect(save().hasAttribute("disabled")).toBe(true);
    }
  });

  test("renders SectorBrowserPolicySection by default for admins and preserves both policy sections when saving", async () => {
    const { server, sectors } = setup();
    const initialCommands = {
      mode: "manual" as const,
      rules: [{ kind: "command" as const, prefix: "git status", action: "allow" as const }],
    };
    const print = seedPrintPolicy(sectors, {
      requireSandbox: true,
      commands: initialCommands,
      secretAllowlist: ["GH_TOKEN"],
    });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });

    const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
    const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));
    expect(browserForm.getByRole("radio", { name: /Strict/ }).getAttribute("aria-checked")).toBe("true");
    expect(browserForm.getByRole("textbox", { name: "Site" })).toBeDefined();

    await app.user.click(browserForm.getByRole("radio", { name: /Balanced/ }));
    await app.user.type(browserForm.getByRole("textbox", { name: "Site" }), "docs.example.com");
    await app.user.click(browserForm.getByRole("button", { name: "Add site" }));
    await app.user.click(browserForm.getByRole("button", { name: "Save browser policy" }));

    const afterBrowserSave = {
      requireSandbox: true,
      commands: initialCommands,
      secretAllowlist: ["GH_TOKEN"],
      browser: {
        level: "balanced" as const,
        sites: [{ pattern: "docs.example.com", access: "read" as const }],
      },
    };
    await waitFor(() => expect(print.policy).toEqual(afterBrowserSave));
    expect(server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.policy).toEqual(
      afterBrowserSave,
    );

    const secrets = executionForm.getByRole("textbox", { name: /^Allowed secrets/ });
    await app.user.type(secrets, "\nSTRIPE_API_KEY");
    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));

    const afterBothSaves = {
      ...afterBrowserSave,
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
    };
    await waitFor(() => expect(print.policy).toEqual(afterBothSaves));
    expect(server.calls.filter((call) => call.method === "updateSector").at(-1)?.params.policy).toEqual(
      afterBothSaves,
    );
    app.unmount();

    await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const reloadedExecution = within(await screen.findByRole("form", { name: "Execution policy" }));
    const reloadedBrowser = within(await screen.findByRole("form", { name: "Browser policy" }));
    expect(
      reloadedExecution.getByRole("switch", { name: "Require sandbox" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      (reloadedExecution.getByRole("textbox", { name: /^Allowed secrets/ }) as HTMLTextAreaElement).value,
    ).toBe("GH_TOKEN\nSTRIPE_API_KEY");
    expect(reloadedBrowser.getByRole("radio", { name: /Balanced/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      within(reloadedBrowser.getByRole("list", { name: "Allowed sites" })).getByText("docs.example.com"),
    ).toBeDefined();
  });

  for (const first of ["browser", "execution"] as const) {
    test(`serializes overlapping policy saves (${first} first delayed) and preserves both edits even if refetch fails`, async () => {
      const { server, sectors } = setup();
      const initialCommands = {
        mode: "manual" as const,
        rules: [{ kind: "command" as const, prefix: "git status", action: "allow" as const }],
      };
      const print = seedPrintPolicy(sectors, {
        requireSandbox: true,
        commands: initialCommands,
        secretAllowlist: ["GH_TOKEN"],
      });
      const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
      const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
      const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));

      await app.user.click(browserForm.getByRole("radio", { name: /Balanced/ }));
      await app.user.type(browserForm.getByRole("textbox", { name: "Site" }), "docs.example.com");
      await app.user.click(browserForm.getByRole("button", { name: "Add site" }));
      await app.user.type(
        executionForm.getByRole("textbox", { name: /^Allowed secrets/ }),
        "\nSTRIPE_API_KEY",
      );

      const held = server.hold("updateSector");
      server.force("getSector", { kind: "error", status: 500, code: "internal" }, 1);
      const saveBrowser = () => browserForm.getByRole("button", { name: "Save browser policy" });
      const saveExecution = () => executionForm.getByRole("button", { name: "Save policy" });
      const updateCalls = () => server.calls.filter((call) => call.method === "updateSector");

      await app.user.click(first === "browser" ? saveBrowser() : saveExecution());
      await waitFor(() => expect(updateCalls()).toHaveLength(1));

      await app.user.click(first === "browser" ? saveExecution() : saveBrowser());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(updateCalls()).toHaveLength(1);

      held.release();

      const expected = {
        requireSandbox: true,
        commands: initialCommands,
        secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
        browser: {
          level: "balanced" as const,
          sites: [{ pattern: "docs.example.com", access: "read" as const }],
        },
      };
      await waitFor(() => expect(updateCalls()).toHaveLength(2));
      await waitFor(() => expect(print.policy).toEqual(expected));
      expect(updateCalls().at(-1)?.params.policy).toEqual(expected);
      expect(
        (executionForm.getByRole("textbox", { name: /^Allowed secrets/ }) as HTMLTextAreaElement).value,
      ).toBe("GH_TOKEN\nSTRIPE_API_KEY");
      expect(browserForm.getByRole("radio", { name: /Balanced/ }).getAttribute("aria-checked")).toBe("true");
    });
  }

  test("reconciles a newer external policy when a failed save drains the queue after an earlier refetch failure", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {
      requireSandbox: true,
      secretAllowlist: ["GH_TOKEN"],
    });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
    const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));
    const getCalls = () => server.calls.filter((call) => call.method === "getSector");
    const updateCalls = () => server.calls.filter((call) => call.method === "updateSector");

    await app.user.click(browserForm.getByRole("radio", { name: /Balanced/ }));
    await app.user.type(browserForm.getByRole("textbox", { name: "Site" }), "docs.example.com");
    await app.user.click(browserForm.getByRole("button", { name: "Add site" }));

    const getsBeforeFirst = getCalls().length;
    server.force("getSector", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(browserForm.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() =>
      expect(print.policy.browser).toEqual({
        level: "balanced",
        sites: [{ pattern: "docs.example.com", access: "read" }],
      }),
    );
    await waitFor(() => expect(getCalls().length).toBeGreaterThan(getsBeforeFirst));
    await waitFor(() =>
      expect(browserForm.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(
        true,
      ),
    );

    await app.user.type(executionForm.getByRole("textbox", { name: /^Allowed secrets/ }), "\nSTRIPE_API_KEY");
    const held = server.hold("updateSector");
    server.force("updateSector", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(2));

    const externalBrowser = {
      level: "free" as const,
      sites: [{ pattern: "admin.example.com", access: "write" as const }],
    };
    const getsBeforeExternal = getCalls().length;
    print.policy = { ...print.policy, browser: externalBrowser };
    await act(async () => {
      server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    });
    await waitFor(() => expect(getCalls().length).toBeGreaterThan(getsBeforeExternal));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    held.release();

    expect(await executionForm.findByText("The server ran into a problem. Try again.")).toBeDefined();
    await waitFor(() =>
      expect(browserForm.getByRole("radio", { name: /Free/ }).getAttribute("aria-checked")).toBe("true"),
    );

    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(3));
    const expected = {
      requireSandbox: true,
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
      browser: externalBrowser,
    };
    await waitFor(() => expect(print.policy).toEqual(expected));
    expect(updateCalls().at(-1)?.params.policy).toEqual(expected);
  });

  test("continues running a queued policy save after the first mutation fails", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {
      requireSandbox: true,
      secretAllowlist: ["GH_TOKEN"],
    });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
    const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));
    const updateCalls = () => server.calls.filter((call) => call.method === "updateSector");

    await app.user.click(browserForm.getByRole("radio", { name: /Balanced/ }));
    await app.user.type(browserForm.getByRole("textbox", { name: "Site" }), "docs.example.com");
    await app.user.click(browserForm.getByRole("button", { name: "Add site" }));
    await app.user.type(executionForm.getByRole("textbox", { name: /^Allowed secrets/ }), "\nSTRIPE_API_KEY");

    const held = server.hold("updateSector");
    server.force("updateSector", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(browserForm.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(1));

    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateCalls()).toHaveLength(1);

    held.release();

    await waitFor(() => expect(updateCalls()).toHaveLength(2));
    const expected = {
      requireSandbox: true,
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
    };
    await waitFor(() => expect(print.policy).toEqual(expected));
    expect(updateCalls().at(-1)?.params.policy).toEqual(expected);
    expect(browserForm.getByRole("radio", { name: /Balanced/ }).getAttribute("aria-checked")).toBe("true");
    expect(browserForm.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  test("preserves a newer successful save when an older external policy arrived before commit and refetch fails", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, {
      secretAllowlist: ["GH_TOKEN"],
      browser: { level: "balanced", sites: [] },
    });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
    const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));
    const getCalls = () => server.calls.filter((call) => call.method === "getSector");
    const updateCalls = () => server.calls.filter((call) => call.method === "updateSector");

    await app.user.click(browserForm.getByRole("radio", { name: /Strict/ }));
    await app.user.type(executionForm.getByRole("textbox", { name: /^Allowed secrets/ }), "\nSTRIPE_API_KEY");

    const held = server.hold("updateSector");
    await app.user.click(browserForm.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(1));

    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateCalls()).toHaveLength(1);

    const getsBeforeExternal = getCalls().length;
    print.policy = { ...print.policy, browser: { level: "free", sites: [] } };
    print.updatedAt = new Date(Date.parse(print.updatedAt) + 1000).toISOString();
    await act(async () => {
      server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    });
    await waitFor(() => expect(getCalls().length).toBeGreaterThan(getsBeforeExternal));
    await waitFor(() =>
      expect(browserForm.getByRole("radio", { name: /Free/ }).getAttribute("aria-checked")).toBe("true"),
    );

    server.force("getSector", { kind: "error", status: 500, code: "internal" }, 1);
    held.release();

    await waitFor(() => expect(updateCalls()).toHaveLength(2));
    const expected = {
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
      browser: { level: "strict" as const, sites: [] },
    };
    await waitFor(() => expect(print.policy).toEqual(expected));
    expect(updateCalls().at(-1)?.params.policy).toEqual(expected);
  });

  test("reconciles a newer external restore of the original policy value even with structural sharing", async () => {
    const { server, sectors } = setup();
    const initialPolicy = {
      secretAllowlist: ["GH_TOKEN"],
      browser: { level: "strict" as const, sites: [] },
    };
    const print = seedPrintPolicy(sectors, structuredClone(initialPolicy));
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_ana", server });
    const executionForm = within(await screen.findByRole("form", { name: "Execution policy" }));
    const browserForm = within(await screen.findByRole("form", { name: "Browser policy" }));
    const getCalls = () => server.calls.filter((call) => call.method === "getSector");
    const updateCalls = () => server.calls.filter((call) => call.method === "updateSector");

    await app.user.click(browserForm.getByRole("radio", { name: /Free/ }));
    const getsBeforeFirst = getCalls().length;
    server.force("getSector", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(browserForm.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(print.policy.browser?.level).toBe("free"));
    await waitFor(() => expect(getCalls().length).toBeGreaterThan(getsBeforeFirst));
    await waitFor(() =>
      expect(browserForm.getByRole("radio", { name: /Free/ }).getAttribute("aria-checked")).toBe("true"),
    );

    const getsBeforeExternal = getCalls().length;
    print.policy = structuredClone(initialPolicy);
    print.updatedAt = new Date(Date.parse(print.updatedAt) + 1000).toISOString();
    await act(async () => {
      server.emit(WORKSPACE, { type: "sector.updated", sectorId: "sec_print" });
    });
    await waitFor(() => expect(getCalls().length).toBeGreaterThan(getsBeforeExternal));
    await waitFor(() =>
      expect(browserForm.getByRole("radio", { name: /Strict/ }).getAttribute("aria-checked")).toBe("true"),
    );

    await app.user.type(executionForm.getByRole("textbox", { name: /^Allowed secrets/ }), "\nSTRIPE_API_KEY");
    await app.user.click(executionForm.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(2));
    const expected = {
      secretAllowlist: ["GH_TOKEN", "STRIPE_API_KEY"],
      browser: { level: "strict" as const, sites: [] },
    };
    await waitFor(() => expect(print.policy).toEqual(expected));
    expect(updateCalls().at(-1)?.params.policy).toEqual(expected);
  });

  test("hides policy controls and browser slot from leads while keeping settings functional", async () => {
    const { server, sectors } = setup();
    const print = seedPrintPolicy(sectors, { browser: initialBrowser, requireSandbox: true });
    const app = await renderApp({ path: SETTINGS, signedInAs: "usr_iris", server });
    expect(await screen.findByRole("form", { name: "Settings" })).toBeDefined();
    expect(screen.queryByRole("form", { name: "Execution policy" })).toBeNull();
    expect(screen.queryByRole("form", { name: "Browser policy" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Require sandbox" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /^Allowed secrets/ })).toBeNull();

    const name = within(screen.getByRole("form", { name: "Settings" })).getByRole("textbox", {
      name: /Name/,
    });
    await app.user.clear(name);
    await app.user.type(name, "Print Ops");
    await app.user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(print.name).toBe("Print Ops"));
    app.unmount();

    const leadRuntime = newTestRuntime({ path: SETTINGS, signedInAs: "usr_iris", server });
    const leadAccess = {
      me: "usr_iris",
      admin: false,
      manage: true,
      member: true,
      known: true,
      error: null,
      retry: () => {},
      seesSpend: false,
      accessGeneration: 0,
    };
    const leadView = await act(async () =>
      render(
        <AppProviders runtime={leadRuntime.runtime}>
          <SettingsView
            workspaceId={WORKSPACE}
            sector={print}
            access={leadAccess}
            browserPolicy={<section aria-label="Browser policy">Slot content</section>}
          />
        </AppProviders>,
      ),
    );
    expect(await leadView.findByRole("form", { name: "Settings" })).toBeDefined();
    expect(leadView.queryByRole("region", { name: "Browser policy" })).toBeNull();
    expect(leadView.queryByRole("form", { name: "Browser policy" })).toBeNull();
    leadView.unmount();

    const adminRuntime = newTestRuntime({ path: SETTINGS, signedInAs: "usr_ana", server });
    const adminView = await act(async () =>
      render(
        <AppProviders runtime={adminRuntime.runtime}>
          <SettingsView
            workspaceId={WORKSPACE}
            sector={print}
            access={{ ...leadAccess, me: "usr_ana", admin: true, seesSpend: true }}
            browserPolicy={<section aria-label="Browser policy">Slot content</section>}
          />
        </AppProviders>,
      ),
    );
    expect(await adminView.findByRole("region", { name: "Browser policy" })).toBeDefined();
    expect(adminView.queryByRole("form", { name: "Browser policy" })).toBeNull();
    expect(adminView.getByRole("form", { name: "Execution policy" })).toBeDefined();
    adminView.unmount();

    const nullSlotRuntime = newTestRuntime({ path: SETTINGS, signedInAs: "usr_ana", server });
    const nullSlotView = await act(async () =>
      render(
        <AppProviders runtime={nullSlotRuntime.runtime}>
          <SettingsView
            workspaceId={WORKSPACE}
            sector={print}
            access={{ ...leadAccess, me: "usr_ana", admin: true, seesSpend: true }}
            browserPolicy={null}
          />
        </AppProviders>,
      ),
    );
    expect(await nullSlotView.findByRole("form", { name: "Execution policy" })).toBeDefined();
    expect(nullSlotView.queryByRole("form", { name: "Browser policy" })).toBeNull();
    nullSlotView.unmount();
  });

  test("rejects policy edits from non-admins and invalid policy payloads in the fake server", async () => {
    const { server, jar } = newTestRuntime({ path: SETTINGS });
    new FakeSectors(server);
    const url = `https://vanr.test/api/v1/workspaces/${WORKSPACE}/sectors/sec_print`;
    const fetcher = server.fetch(jar);

    jar.session = server.sessionFor("usr_iris");
    const forbidden = await fetcher(url, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: { requireSandbox: true } }),
    });
    expect(forbidden.status).toBe(403);

    jar.session = server.sessionFor("usr_ana");
    const invalid = await fetcher(url, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: { secretAllowlist: ["x".repeat(201)] } }),
    });
    expect(invalid.status).toBe(400);
  });
});
