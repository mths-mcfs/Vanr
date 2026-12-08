import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { invoiceSpec, WORKSPACE, withProcesses } from "./testing.test.ts";

const LIST = `/workspace/${WORKSPACE}/processes`;

async function openList(signedInAs = "usr_ana") {
  const server = newServer();
  const fake = withProcesses(server);
  const app = await renderApp({ path: LIST, signedInAs, server });
  await screen.findByRole("heading", { level: 1, name: "Processes" });
  return { app, fake };
}

describe("the processes", () => {
  test("the ones in use, each with its sector, state and version; a sector, a word or the archive narrows them", async () => {
    const { app } = await openList();
    const list = within(await screen.findByRole("list", { name: "In use" }));
    const invoices = within(list.getByRole("article", { name: "Pay supplier invoices" }));
    expect(invoices.getByText("Active")).toBeDefined();
    expect(invoices.getByText(/Finance · Version 2/)).toBeDefined();
    const onboard = within(list.getByRole("article", { name: "Onboard a client" }));
    expect(onboard.getByText(/Operations · Not published yet/)).toBeDefined();
    expect(list.queryByRole("article", { name: "Old payroll" })).toBeNull();
    expect(invoices.getByRole("link", { name: "Pay supplier invoices" }).getAttribute("href")).toBe(
      `${LIST}/prc_invoices`,
    );

    await app.user.selectOptions(screen.getByRole("combobox", { name: "Sector" }), "Operations");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pay supplier invoices" })).toBeNull());
    expect(screen.getByRole("article", { name: "Onboard a client" })).toBeDefined();

    await app.user.selectOptions(screen.getByRole("combobox", { name: "Sector" }), "All sectors");
    await app.user.type(screen.getByRole("searchbox", { name: "Find a process" }), "invoice");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Onboard a client" })).toBeNull());
    expect(screen.getByRole("article", { name: "Pay supplier invoices" })).toBeDefined();

    await app.user.clear(screen.getByRole("searchbox", { name: "Find a process" }));
    await app.user.click(screen.getByRole("tab", { name: "Archived" }));
    const archived = within(await screen.findByRole("list", { name: "Archived" }));
    expect(archived.getByRole("article", { name: "Old payroll" })).toBeDefined();
    expect(archived.queryByRole("article", { name: "Pay supplier invoices" })).toBeNull();
  });

  test("a blank process is made in the sector picked and opens in the editor", async () => {
    const { app, fake } = await openList();
    await app.user.click(screen.getByRole("button", { name: "New process" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New process" }));
    await app.user.selectOptions(dialog.getByRole("combobox", { name: "Sector" }), "Operations");
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Close the month");
    await app.user.click(dialog.getByRole("button", { name: "Create process" }));

    await screen.findByRole("heading", { level: 1, name: "Close the month" });
    expect(app.address()).toBe(`${LIST}/prc_new3`);
    expect(fake.callsOf("createProcess")[0]?.body).toEqual({
      sectorId: "sec_ops",
      name: "Close the month",
      description: "",
      spec: { version: 1, name: "Close the month", triggers: [{ kind: "manual" }], steps: [], edges: [] },
    });
  });

  test("from a description: the drafted steps and what they lack show before anything is saved", async () => {
    const { app, fake } = await openList();
    fake.draft = () => ({
      spec: { ...invoiceSpec(), entry: undefined },
      issues: [{ code: "entry_missing", message: "The entry step is missing", stepIds: [] }],
      summary: "Checks each invoice, asks finance, then marks it paid.",
      source: "model",
    });
    await app.user.click(screen.getByRole("button", { name: "New process" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New process" }));
    await app.user.click(dialog.getByRole("tab", { name: "From a description" }));
    await app.user.selectOptions(
      dialog.getByRole("combobox", { name: "Language of the draft" }),
      "Portuguese",
    );
    await app.user.type(
      dialog.getByRole("textbox", { name: "What does this process do?" }),
      "When an invoice arrives, check it, ask finance and mark it paid.",
    );
    expect(fake.callsOf("createProcessDraft")).toEqual([]);
    await app.user.click(dialog.getByRole("button", { name: "Draft the steps" }));

    const draft = within(await screen.findByRole("region", { name: "The draft" }));
    expect(draft.getByText("Checks each invoice, asks finance, then marks it paid.")).toBeDefined();
    expect(draft.getByText(/3 steps · 2 links · drafted by a model/)).toBeDefined();
    expect(within(draft.getByRole("list", { name: "Drafted steps" })).getAllByRole("listitem")).toHaveLength(
      3,
    );
    expect(
      within(draft.getByRole("list", { name: "What the draft still lacks" })).getByText(
        "Choose the first step.",
      ),
    ).toBeDefined();
    expect(fake.callsOf("createProcessDraft")[0]?.body).toEqual({
      sectorId: "sec_finance",
      description: "When an invoice arrives, check it, ask finance and mark it paid.",
      language: "pt",
    });
    expect(fake.callsOf("createProcess")).toEqual([]);

    await app.user.click(draft.getByRole("button", { name: "Create process from this draft" }));
    await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
    const created = fake.callsOf("createProcess")[0]?.body;
    expect(created?.sectorId).toBe("sec_finance");
    expect(created?.description).toBe("When an invoice arrives, check it, ask finance and mark it paid.");
    expect((created?.spec as { steps: unknown[] } | undefined)?.steps).toHaveLength(3);
  });

  test("a draft belongs to the sector it was made for: picking another sector puts it away", async () => {
    const { app, fake } = await openList();
    await app.user.click(screen.getByRole("button", { name: "New process" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New process" }));
    await app.user.click(dialog.getByRole("tab", { name: "From a description" }));
    await app.user.type(dialog.getByRole("textbox", { name: "What does this process do?" }), "Pay invoices.");
    await app.user.click(dialog.getByRole("button", { name: "Draft the steps" }));
    await screen.findByRole("region", { name: "The draft" });
    expect(fake.callsOf("createProcessDraft")[0]?.body.sectorId).toBe("sec_finance");

    await app.user.selectOptions(dialog.getByRole("combobox", { name: "Sector" }), "Operations");
    expect(screen.queryByRole("region", { name: "The draft" })).toBeNull();
    expect(dialog.queryByRole("button", { name: "Create process from this draft" })).toBeNull();
    expect(fake.callsOf("createProcess")).toEqual([]);
  });

  test("only a person who manages a sector is offered a new process, in the sectors they manage", async () => {
    await openList("usr_iris");
    await screen.findByRole("list", { name: "In use" });
    expect(screen.queryByRole("button", { name: "New process" })).toBeNull();
  });

  test("a sector's lead makes processes only in the sectors they lead", async () => {
    const { app } = await openList("usr_tomas");
    await app.user.click(await screen.findByRole("button", { name: "New process" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New process" }));
    const options = within(dialog.getByRole("combobox", { name: "Sector" })).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Finance"]);
  });
});
