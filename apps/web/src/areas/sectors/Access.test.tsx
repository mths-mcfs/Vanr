import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.ts";

const PRINT = `/workspace/${WORKSPACE}/sectors/sec_print`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

async function openAccess(signedInAs: string, prepare?: (sectors: FakeSectors) => void, path = PRINT) {
  const { server, sectors } = setup();
  prepare?.(sectors);
  const app = await renderApp({ path, signedInAs, server });
  await app.user.click(await screen.findByRole("tab", { name: "Access & connectors" }));
  const tab = within(await screen.findByRole("region", { name: "Access & connectors" }));
  return { app, server, sectors, tab };
}

describe("a sector's people", () => {
  test("the lead changes a role, adds a person and takes one out", async () => {
    const { app, sectors, tab } = await openAccess("usr_iris");
    const people = within(await tab.findByRole("list", { name: "People" }));
    expect(await people.findByRole("article", { name: "Íris Valença" })).toBeDefined();
    const jonas = within(people.getByRole("article", { name: "Jonas Lind" }));

    await chooseOption(app, jonas.getByRole("combobox", { name: "Role of Jonas Lind" }), "Lead");
    await waitFor(() =>
      expect(sectors.members.find((each) => each.userId === "usr_jonas")?.role).toBe("lead"),
    );

    const form = within(tab.getByRole("form", { name: "Add person" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Person" }), "Tomás Eriksen");
    await app.user.click(form.getByRole("button", { name: "Add person" }));
    expect(await people.findByRole("article", { name: "Tomás Eriksen" })).toBeDefined();
    expect(sectors.members.find((each) => each.userId === "usr_tomas")?.role).toBe("member");

    await app.user.click(people.getByRole("button", { name: "Remove Tomás Eriksen" }));
    await waitFor(() => expect(people.queryByRole("article", { name: "Tomás Eriksen" })).toBeNull());
  });

  test("a member reads the people and the grants but changes nothing", async () => {
    const { tab } = await openAccess("usr_tomas", (sectors) =>
      sectors.members.push({ sectorId: "sec_print", userId: "usr_tomas", role: "member", createdAt: "" }),
    );
    const people = within(await tab.findByRole("list", { name: "People" }));
    const iris = within(await people.findByRole("article", { name: "Íris Valença" }));
    expect(iris.getByText("Lead")).toBeDefined();
    expect(people.queryByRole("combobox")).toBeNull();
    expect(people.queryByRole("button")).toBeNull();
    expect(tab.queryByRole("form")).toBeNull();
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    expect(await grants.findByRole("article", { name: "Scout" })).toBeDefined();
    expect(grants.queryByRole("button")).toBeNull();
  });
});

describe("a sector's connectors and resources", () => {
  test("an admin grants an agent and revokes it", async () => {
    const { app, sectors, tab } = await openAccess("usr_ana");
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    const scout = within(await grants.findByRole("article", { name: "Scout" }));
    expect(scout.getByText(/Agent, Use, granted/)).toBeDefined();

    const form = within(tab.getByRole("form", { name: "Grant" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Resource" }), "Ledger");
    await chooseOption(app, form.getByRole("combobox", { name: "Access" }), "Write");
    await app.user.click(form.getByRole("button", { name: "Grant" }));
    const ledger = within(await grants.findByRole("article", { name: "Ledger" }));
    expect(ledger.getByText(/Agent, Write, granted/)).toBeDefined();
    expect(sectors.grants.at(-1)).toMatchObject({
      resourceKind: "agent",
      resourceId: "agt_ledger",
      mode: "write",
    });

    await app.user.click(ledger.getByRole("button", { name: "Revoke Ledger" }));
    await waitFor(() => expect(grants.queryByRole("article", { name: "Ledger" })).toBeNull());
  });

  test("a kind with no list to pick from is granted by its id", async () => {
    const { app, sectors, tab } = await openAccess("usr_ana");
    const form = within(await tab.findByRole("form", { name: "Grant" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Kind" }), "Runner folder");
    await app.user.type(form.getByRole("textbox", { name: "Resource" }), "rf_invoices");
    await app.user.click(form.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(sectors.grants.at(-1)).toMatchObject({
        resourceKind: "runner_folder",
        resourceId: "rf_invoices",
      }),
    );
    expect(await tab.findByRole("article", { name: "rf_invoices" })).toBeDefined();
  });

  test("the lead sees the grants but only an admin grants or revokes", async () => {
    const { tab } = await openAccess("usr_iris");
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    expect(await grants.findByRole("article", { name: "Scout" })).toBeDefined();
    expect(grants.queryByRole("button", { name: "Revoke Scout" })).toBeNull();
    expect(tab.queryByRole("form", { name: "Grant" })).toBeNull();
  });
});

describe("someone outside the sector", () => {
  test("is told who sees its people and grants, once, with nothing to change", async () => {
    const { server, tab } = await openAccess("usr_tomas");
    expect(await tab.findByText("Only the sector's members see this")).toBeDefined();
    expect(tab.queryByRole("list", { name: "People" })).toBeNull();
    expect(tab.queryByRole("form")).toBeNull();
    expect(tab.queryByText("The sector's grants could not be loaded")).toBeNull();
    expect(server.calls.filter((call) => call.method === "listSectorGrants")).toEqual([]);
  });
});
