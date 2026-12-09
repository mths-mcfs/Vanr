import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";

const PRINT = `/workspace/${WORKSPACE}/sectors/sec_print`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

async function openAccess(
  signedInAs: string,
  prepare?: (sectors: FakeSectors, server: FakeServer) => void,
  path = PRINT,
) {
  const { server, sectors } = setup();
  prepare?.(sectors, server);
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
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Tomás Eriksen from the sector?" }),
    );
    await app.user.click(confirm.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(people.queryByRole("article", { name: "Tomás Eriksen" })).toBeNull());
  });

  test("taking someone out asks first, and a second click sends nothing more", async () => {
    const { app, server, tab } = await openAccess("usr_iris");
    const people = within(await tab.findByRole("list", { name: "People" }));
    await app.user.click(await people.findByRole("button", { name: "Remove Jonas Lind" }));
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(confirm.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(server.calls.filter((call) => call.method === "deleteSectorMember")).toEqual([]);

    const held = server.hold("deleteSectorMember");
    await app.user.click(people.getByRole("button", { name: "Remove Jonas Lind" }));
    const again = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(again.getByRole("button", { name: "Remove" }));
    await app.user.click(again.getByRole("button", { name: "Remove" }));
    held.release();
    await waitFor(() => expect(people.queryByRole("article", { name: "Jonas Lind" })).toBeNull());
    expect(server.calls.filter((call) => call.method === "deleteSectorMember").length).toBe(1);
  });

  test("a lead who takes themselves out loses the lead's controls at once", async () => {
    const { app, tab } = await openAccess("usr_iris");
    const people = within(await tab.findByRole("list", { name: "People" }));
    await app.user.click(await people.findByRole("button", { name: "Remove Íris Valença" }));
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Íris Valença from the sector?" }),
    );
    expect(confirm.getByText(/Only its lead or a workspace admin can add you back/)).toBeDefined();
    await app.user.click(confirm.getByRole("button", { name: "Remove" }));
    expect(await tab.findByText("Only the sector's members see this")).toBeDefined();

    await app.user.click(screen.getByRole("tab", { name: "Overview" }));
    const toggle = await screen.findByRole("switch", { name: "Print runs" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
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
    expect(await grants.findByRole("article", { name: "dbc_ledger" })).toBeDefined();
    expect(grants.queryByRole("button")).toBeNull();
  });
});

describe("a sector's connectors and resources", () => {
  test("an admin grants a data source and revokes it, after a confirmation, and is never offered an agent", async () => {
    const { app, server, sectors, tab } = await openAccess("usr_ana", (_sectors, server) => {
      server.connections.databases.push({
        id: "dbc_orders",
        workspaceId: WORKSPACE,
        agents: [],
        canWrite: false,
        database: "orders",
        disabledActions: [],
        hiddenSuggestion: [],
        host: "db.example.com",
        label: "Orders warehouse",
        provider: "neon",
        status: "active",
        username: "reader",
        sslmode: "require",
        port: 5432,
      });
    });
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    // A grant whose resource isn't listed shows by its id.
    const ledger = within(await grants.findByRole("article", { name: "dbc_ledger" }));
    expect(ledger.getByText(/Data source, Use, granted/)).toBeDefined();

    const form = within(tab.getByRole("form", { name: "Grant" }));
    await app.user.click(form.getByRole("combobox", { name: "Kind" }));
    expect(await screen.findByRole("option", { name: "Data source" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Agent" }) === null).toBe(true);
    await app.user.click(screen.getByRole("option", { name: "Data source" }));
    await chooseOption(app, await form.findByRole("combobox", { name: "Resource" }), "Orders warehouse");
    await chooseOption(app, form.getByRole("combobox", { name: "Access" }), "Read");
    await app.user.click(form.getByRole("button", { name: "Grant" }));
    const orders = within(await grants.findByRole("article", { name: "Orders warehouse" }));
    expect(orders.getByText(/Data source, Read, granted/)).toBeDefined();
    expect(sectors.grants.at(-1)).toMatchObject({
      resourceKind: "data_source",
      resourceId: "dbc_orders",
      mode: "read",
    });

    await app.user.click(orders.getByRole("button", { name: "Revoke Orders warehouse" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Revoke Orders warehouse?" }));
    await app.user.click(confirm.getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(grants.queryByRole("article", { name: "Orders warehouse" }) === null).toBe(true),
    );
    expect(server.calls.filter((call) => call.method === "revokeSectorGrant").length).toBe(1);
  });

  test("a runner folder is picked from what each runner shares, as <runnerId>:<path>", async () => {
    const { app, sectors, tab } = await openAccess("usr_ana", (_sectors, server) => {
      const [studio, shed] = server.runnerWork.runners;
      if (studio !== undefined) studio.access.folders = [{ agents: [], path: "~/invoices" }];
      if (shed !== undefined) {
        shed.access.folders = [{ agents: [], path: "~/old" }];
        shed.revokedAt = "2026-11-01T00:00:00.000Z";
      }
    });
    const form = within(await tab.findByRole("form", { name: "Grant" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Kind" }), "Runner folder");
    expect(form.getByText("A folder a runner shares, as <runnerId>:<path>.")).toBeDefined();
    await app.user.click(form.getByRole("combobox", { name: "Resource" }));
    // A revoked runner's folders are not offered: the server would not find them.
    expect(screen.queryByRole("option", { name: "Shed box: ~/old" })).toBeNull();
    await app.user.click(await screen.findByRole("option", { name: "Studio Mac: ~/invoices" }));
    await app.user.click(form.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(sectors.grants.at(-1)).toMatchObject({
        resourceKind: "runner_folder",
        resourceId: "rnr_studio:~/invoices",
      }),
    );
    expect(await tab.findByRole("article", { name: "Studio Mac: ~/invoices" })).toBeDefined();
  });

  test("with the runners not loaded, a runner folder is typed in the shape the server takes", async () => {
    const { app, sectors, tab } = await openAccess("usr_ana", (_sectors, server) => {
      const [studio] = server.runnerWork.runners;
      if (studio !== undefined) studio.access.folders = [{ agents: [], path: "~/invoices" }];
      server.force("listRunners", { kind: "error", status: 500, code: "internal" }, 100);
    });
    const form = within(await tab.findByRole("form", { name: "Grant" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Kind" }), "Runner folder");
    const input = await form.findByRole("textbox", { name: "Resource" });
    await app.user.type(input, "rf_invoices");
    expect(form.getByRole("button", { name: "Grant" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(input);
    await app.user.type(input, "rnr_studio:~/invoices");
    await app.user.click(form.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(sectors.grants.at(-1)).toMatchObject({
        resourceKind: "runner_folder",
        resourceId: "rnr_studio:~/invoices",
      }),
    );
  });

  test("the workspace's own connectors are offered next to the catalog's", async () => {
    const { app, tab } = await openAccess("usr_ana", (_sectors, server) => {
      server.connections.servers.push({
        id: "con_crm",
        workspaceId: WORKSPACE,
        label: "Shop CRM",
        serverUrl: "https://crm.example.com/mcp",
        createdAt: "2026-11-01T00:00:00.000Z",
        tools: [],
        vettedAt: null,
        needsKey: false,
        oauth: false,
      });
    });
    const form = within(await tab.findByRole("form", { name: "Grant" }));
    await chooseOption(app, form.getByRole("combobox", { name: "Kind" }), "Connector");
    await chooseOption(app, await form.findByRole("combobox", { name: "Resource" }), "Shop CRM");
  });

  test("the lead sees the grants but only an admin grants or revokes", async () => {
    const { tab } = await openAccess("usr_iris");
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    expect(await grants.findByRole("article", { name: "dbc_ledger" })).toBeDefined();
    expect(grants.queryByRole("button", { name: "Revoke dbc_ledger" })).toBeNull();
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

describe("an archived sector's access", () => {
  test("takes no new person, role or grant, but still lets people and grants go", async () => {
    const { app, sectors, tab } = await openAccess(
      "usr_ana",
      (sectors) => {
        sectors.members.push({
          sectorId: "sec_wholesale",
          userId: "usr_jonas",
          role: "member",
          createdAt: "",
        });
        sectors.grants.push({
          id: "grt_old",
          sectorId: "sec_wholesale",
          resourceKind: "data_source",
          resourceId: "dbc_ledger",
          mode: "read",
          createdAt: "2026-11-01T00:00:00.000Z",
          createdBy: "usr_ana",
          revokedAt: null,
        });
      },
      `/workspace/${WORKSPACE}/sectors/sec_wholesale`,
    );
    const people = within(await tab.findByRole("list", { name: "People" }));
    const jonas = within(await people.findByRole("article", { name: "Jonas Lind" }));
    expect(jonas.queryByRole("combobox")).toBeNull();
    expect(jonas.getByText("Member")).toBeDefined();
    expect(tab.queryByRole("form", { name: "Add person" })).toBeNull();
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    await grants.findByRole("article", { name: "dbc_ledger" });
    expect(tab.queryByRole("form", { name: "Grant" })).toBeNull();

    await app.user.click(grants.getByRole("button", { name: "Revoke dbc_ledger" }));
    const revoke = within(await screen.findByRole("alertdialog", { name: "Revoke dbc_ledger?" }));
    await app.user.click(revoke.getByRole("button", { name: "Revoke" }));
    // The list goes with its last row: wait on the tab, which stays.
    await waitFor(() => expect(tab.queryByRole("article", { name: "dbc_ledger" })).toBeNull());
    await app.user.click(jonas.getByRole("button", { name: "Remove Jonas Lind" }));
    const remove = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(remove.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(tab.queryByRole("article", { name: "Jonas Lind" })).toBeNull());
    expect(sectors.members.some((each) => each.sectorId === "sec_wholesale")).toBe(false);
  });

  test("in-flight add person and add grant lock their pickers, Escape restores focus, and catalog connectors survive custom failure", async () => {
    const { app, server, tab } = await openAccess("usr_ana", () => {});
    // Escape returns focus to the Remove trigger.
    const people = within(await tab.findByRole("list", { name: "People" }));
    const removeBtn = people.getByRole("button", { name: "Remove Íris Valença" });
    await app.user.click(removeBtn);
    await screen.findByRole("alertdialog", { name: "Remove Íris Valença from the sector?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(removeBtn));

    // Escape returns focus to the Revoke trigger.
    const grants = within(await tab.findByRole("list", { name: "Connectors and resources" }));
    const revokeBtn = grants.getByRole("button", { name: "Revoke dbc_ledger" });
    await app.user.click(revokeBtn);
    await screen.findByRole("alertdialog", { name: "Revoke dbc_ledger?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(revokeBtn));

    // In-flight Add person locks the person picker so the failure is not lost.
    const addForm = within(tab.getByRole("form", { name: "Add person" }));
    const personSelect = addForm.getByRole("combobox", { name: "Person" });
    await chooseOption(app, personSelect, "Tomás Eriksen");
    const heldAdd = server.hold("setSectorMember");
    server.force("setSectorMember", { kind: "error", status: 500, code: "internal" });
    await app.user.click(addForm.getByRole("button", { name: "Add person" }));
    expect(
      personSelect.hasAttribute("disabled") || personSelect.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    heldAdd.release();
    await addForm.findByText(/The server ran into a problem/i);

    // A failed custom connector fetch keeps the loaded catalog connectors selectable.
    server.force("getConnectorCustom", { kind: "error", status: 500, code: "internal" }, 4);
    const grantForm = within(tab.getByRole("form", { name: "Grant" }));
    await chooseOption(app, grantForm.getByRole("combobox", { name: "Kind" }), "Connector");
    expect(await grantForm.findByRole("combobox", { name: "Resource" })).toBeDefined();
    expect(grantForm.queryByRole("textbox", { name: "Resource" }) === null).toBe(true);
  });

  test("when catalog connectors fail and custom connectors are empty, Resource stays a manual ID input", async () => {
    // Connector is the kind the form starts on: the catalog fails from the first ask.
    const { app, server, tab } = await openAccess("usr_ana", (_sectors, server) =>
      server.force("listConnectors", { kind: "error", status: 500, code: "internal" }, 4),
    );
    const grantForm = within(tab.getByRole("form", { name: "Grant" }));
    await chooseOption(app, grantForm.getByRole("combobox", { name: "Kind" }), "Connector");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "listConnectors").length).toBe(4),
    );
    await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));
    expect(grantForm.getByRole("textbox", { name: "Resource" })).toBeDefined();
    expect(grantForm.queryByRole("combobox", { name: "Resource" }) === null).toBe(true);
  });
});
