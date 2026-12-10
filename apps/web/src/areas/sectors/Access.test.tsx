import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";

const PRINT = `/workspace/${WORKSPACE}/sectors/sec_print`;
const WHOLESALE = `/workspace/${WORKSPACE}/sectors/sec_wholesale`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

/** Opens one of the sector's sub-views: its people, or what it may use. */
async function open(
  view: "people" | "access",
  signedInAs: string,
  prepare?: (sectors: FakeSectors, server: FakeServer) => void,
  sector = PRINT,
) {
  const { server, sectors } = setup();
  prepare?.(sectors, server);
  const app = await renderApp({ path: `${sector}?view=${view}`, signedInAs, server });
  await screen.findByRole("heading", { level: 1 });
  return { app, server, sectors };
}

const list = async (name: string) => within(await screen.findByRole("list", { name }));
const form = async (name: string) => within(await screen.findByRole("form", { name }));

const tomas = { sectorId: "sec_print", userId: "usr_tomas", role: "member" as const, createdAt: "" };

describe("a sector's people", () => {
  test("open from the people row of the sector's page", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_iris", server });
    await app.user.click(await screen.findByRole("link", { name: /People/ }));
    expect(app.address()).toBe(`${PRINT}?view=people`);
    expect((await list("People")).getByText("Íris Valença")).toBeDefined();
  });

  test("the lead changes a role, adds a person and takes one out", async () => {
    const { app, sectors } = await open("people", "usr_iris");
    const people = await list("People");
    expect(await people.findByText("Íris Valença")).toBeDefined();

    await chooseOption(app, people.getByRole("combobox", { name: "Role of Jonas Lind" }), "Lead");
    await waitFor(() =>
      expect(sectors.members.find((each) => each.userId === "usr_jonas")?.role).toBe("lead"),
    );

    const add = await form("Add person");
    await chooseOption(app, add.getByRole("combobox", { name: "Person" }), "Tomás Eriksen");
    await app.user.click(add.getByRole("button", { name: "Add person" }));
    expect(await people.findByText("Tomás Eriksen")).toBeDefined();
    expect(sectors.members.find((each) => each.userId === "usr_tomas")?.role).toBe("member");

    await app.user.click(people.getByRole("button", { name: "Remove Tomás Eriksen" }));
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Tomás Eriksen from the sector?" }),
    );
    await app.user.click(confirm.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(people.queryByText("Tomás Eriksen") === null).toBe(true));
  });

  test("taking someone out asks first, and a second click sends nothing more", async () => {
    const { app, server } = await open("people", "usr_iris");
    const people = await list("People");
    await app.user.click(await people.findByRole("button", { name: "Remove Jonas Lind" }));
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(confirm.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(server.calls.filter((call) => call.method === "deleteSectorMember")).toEqual([]);

    const held = server.hold("deleteSectorMember");
    await app.user.click(people.getByRole("button", { name: "Remove Jonas Lind" }));
    const again = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(again.getByRole("button", { name: "Remove" }));
    await app.user.click(again.getByRole("button", { name: "Remove" }));
    held.release();
    await waitFor(() => expect(people.queryByText("Jonas Lind") === null).toBe(true));
    expect(server.calls.filter((call) => call.method === "deleteSectorMember").length).toBe(1);
  });

  test("a lead who takes themselves out loses the lead's controls at once", async () => {
    const { app } = await open("people", "usr_iris");
    const people = await list("People");
    await app.user.click(await people.findByRole("button", { name: "Remove Íris Valença" }));
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Remove Íris Valença from the sector?" }),
    );
    expect(confirm.getByText(/Only its lead or a workspace admin can add you back/)).toBeDefined();
    await app.user.click(confirm.getByRole("button", { name: "Remove" }));
    expect(
      await screen.findByText(
        "Who is in the sector and what it may use is shown to its members and the workspace's admins.",
      ),
    ).toBeDefined();

    await app.user.click(screen.getByRole("link", { name: /Print jobs for the shops/ }));
    await waitFor(() => expect(app.address()).toBe(PRINT));
    const toggle = await screen.findByRole("switch", { name: "Running" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(within(screen.getByRole("main")).queryByRole("link", { name: "Settings" }) === null).toBe(true);
  });

  test("a member reads the people and the grants but changes nothing", async () => {
    const { app } = await open("people", "usr_tomas", (sectors) => sectors.members.push(tomas));
    const people = await list("People");
    expect(await people.findByText("Íris Valença")).toBeDefined();
    expect(people.getByText("Lead")).toBeDefined();
    expect(people.queryByRole("combobox") === null).toBe(true);
    expect(people.queryByRole("button") === null).toBe(true);
    expect(screen.queryByRole("form") === null).toBe(true);
    app.unmount();

    await open("access", "usr_tomas", (sectors) => sectors.members.push(tomas));
    const grants = await list("What it may use");
    expect(await grants.findByText("dbc_ledger")).toBeDefined();
    expect(grants.queryByRole("button") === null).toBe(true);
  });
});

describe("what a sector may use", () => {
  test("opens from its row of the sector's page", async () => {
    const { server } = setup();
    const app = await renderApp({ path: PRINT, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("link", { name: "What it may use" }));
    expect(app.address()).toBe(`${PRINT}?view=access`);
    expect(await (await list("What it may use")).findByText("dbc_ledger")).toBeDefined();
  });

  test("an admin grants a data source and revokes it, after a confirmation, and is never offered an agent", async () => {
    const { app, server, sectors } = await open("access", "usr_ana", (_sectors, server) => {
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
    const grants = await list("What it may use");
    // A grant whose resource isn't listed shows by its id.
    expect(await grants.findByText("dbc_ledger")).toBeDefined();
    expect(grants.getByText("Data source, Use")).toBeDefined();

    const add = await form("Grant");
    await app.user.click(add.getByRole("combobox", { name: "Kind" }));
    expect(await screen.findByRole("option", { name: "Data source" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Agent" }) === null).toBe(true);
    await app.user.click(screen.getByRole("option", { name: "Data source" }));
    await chooseOption(app, await add.findByRole("combobox", { name: "Resource" }), "Orders warehouse");
    await chooseOption(app, add.getByRole("combobox", { name: "Access" }), "Read");
    await app.user.click(add.getByRole("button", { name: "Grant" }));
    expect(await grants.findByText("Orders warehouse")).toBeDefined();
    expect(grants.getByText("Data source, Read")).toBeDefined();
    expect(sectors.grants.at(-1)).toMatchObject({
      resourceKind: "data_source",
      resourceId: "dbc_orders",
      mode: "read",
    });

    await app.user.click(grants.getByRole("button", { name: "Revoke Orders warehouse" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Revoke Orders warehouse?" }));
    await app.user.click(confirm.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(grants.queryByText("Orders warehouse") === null).toBe(true));
    expect(server.calls.filter((call) => call.method === "revokeSectorGrant").length).toBe(1);
  });

  test("a runner folder is picked from what each runner shares, as <runnerId>:<path>", async () => {
    const { app, sectors } = await open("access", "usr_ana", (_sectors, server) => {
      const [studio, shed] = server.runnerWork.runners;
      if (studio !== undefined) studio.access.folders = [{ agents: [], path: "~/invoices" }];
      if (shed !== undefined) {
        shed.access.folders = [{ agents: [], path: "~/old" }];
        shed.revokedAt = "2026-11-01T00:00:00.000Z";
      }
    });
    const add = await form("Grant");
    await chooseOption(app, add.getByRole("combobox", { name: "Kind" }), "Runner folder");
    expect(add.getByText("A folder a runner shares, as <runnerId>:<path>.")).toBeDefined();
    await app.user.click(add.getByRole("combobox", { name: "Resource" }));
    // A revoked runner's folders are not offered: the server would not find them.
    expect(screen.queryByRole("option", { name: "Shed box: ~/old" }) === null).toBe(true);
    await app.user.click(await screen.findByRole("option", { name: "Studio Mac: ~/invoices" }));
    await app.user.click(add.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(sectors.grants.at(-1)).toMatchObject({
        resourceKind: "runner_folder",
        resourceId: "rnr_studio:~/invoices",
      }),
    );
    expect(await (await list("What it may use")).findByText("Studio Mac: ~/invoices")).toBeDefined();
  });

  test("with the runners not loaded, a runner folder is typed in the shape the server takes", async () => {
    const { app, sectors } = await open("access", "usr_ana", (_sectors, server) => {
      const [studio] = server.runnerWork.runners;
      if (studio !== undefined) studio.access.folders = [{ agents: [], path: "~/invoices" }];
      server.force("listRunners", { kind: "error", status: 500, code: "internal" }, 100);
    });
    const add = await form("Grant");
    await chooseOption(app, add.getByRole("combobox", { name: "Kind" }), "Runner folder");
    const input = await add.findByRole("textbox", { name: "Resource" });
    await app.user.type(input, "rf_invoices");
    expect(add.getByRole("button", { name: "Grant" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(input);
    await app.user.type(input, "rnr_studio:~/invoices");
    await app.user.click(add.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(sectors.grants.at(-1)).toMatchObject({
        resourceKind: "runner_folder",
        resourceId: "rnr_studio:~/invoices",
      }),
    );
  });

  test("the workspace's own connectors are offered next to the catalog's", async () => {
    const { app } = await open("access", "usr_ana", (_sectors, server) => {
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
    const add = await form("Grant");
    await chooseOption(app, add.getByRole("combobox", { name: "Kind" }), "Connector");
    await chooseOption(app, await add.findByRole("combobox", { name: "Resource" }), "Shop CRM");
  });

  test("the lead sees the grants but only an admin grants or revokes", async () => {
    await open("access", "usr_iris");
    const grants = await list("What it may use");
    expect(await grants.findByText("dbc_ledger")).toBeDefined();
    expect(grants.queryByRole("button", { name: "Revoke dbc_ledger" }) === null).toBe(true);
    expect(screen.queryByRole("form", { name: "Grant" }) === null).toBe(true);
  });
});

describe("someone outside the sector", () => {
  test("is told who sees its people and grants, with nothing to change", async () => {
    const body =
      "Who is in the sector and what it may use is shown to its members and the workspace's admins.";
    const { app } = await open("people", "usr_tomas");
    expect(await screen.findByText(body)).toBeDefined();
    expect(screen.queryByRole("list", { name: "People" }) === null).toBe(true);
    expect(screen.queryByRole("form") === null).toBe(true);
    app.unmount();

    const { server } = await open("access", "usr_tomas");
    expect(await screen.findByText(body)).toBeDefined();
    expect(screen.queryByText("The sector's grants could not be loaded") === null).toBe(true);
    expect(server.calls.filter((call) => call.method === "listSectorGrants")).toEqual([]);
  });
});

describe("an archived sector's access", () => {
  const prepare = (sectors: FakeSectors) => {
    sectors.members.push({ sectorId: "sec_wholesale", userId: "usr_jonas", role: "member", createdAt: "" });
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
  };

  test("takes no new person or role, but still lets people go", async () => {
    const { app, sectors } = await open("people", "usr_ana", prepare, WHOLESALE);
    const people = await list("People");
    expect(await people.findByText("Jonas Lind")).toBeDefined();
    expect(people.queryByRole("combobox") === null).toBe(true);
    expect(people.getByText("Member")).toBeDefined();
    expect(screen.queryByRole("form", { name: "Add person" }) === null).toBe(true);

    await app.user.click(people.getByRole("button", { name: "Remove Jonas Lind" }));
    const remove = within(
      await screen.findByRole("alertdialog", { name: "Remove Jonas Lind from the sector?" }),
    );
    await app.user.click(remove.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByText("Jonas Lind") === null).toBe(true));
    expect(sectors.members.some((each) => each.sectorId === "sec_wholesale")).toBe(false);
  });

  test("takes no new grant, but still lets grants go", async () => {
    const { app } = await open("access", "usr_ana", prepare, WHOLESALE);
    const grants = await list("What it may use");
    await grants.findByText("dbc_ledger");
    expect(screen.queryByRole("form", { name: "Grant" }) === null).toBe(true);

    await app.user.click(grants.getByRole("button", { name: "Revoke dbc_ledger" }));
    const revoke = within(await screen.findByRole("alertdialog", { name: "Revoke dbc_ledger?" }));
    await app.user.click(revoke.getByRole("button", { name: "Revoke" }));
    // The list goes with its last row.
    await waitFor(() => expect(screen.queryByText("dbc_ledger") === null).toBe(true));
    expect(await screen.findByText(/Nothing granted yet\./)).toBeDefined();
  });
});

describe("in-flight changes and focus", () => {
  test("Escape puts the focus back on Remove, and an in-flight add locks its person picker", async () => {
    const { app, server } = await open("people", "usr_ana");
    const people = await list("People");
    const removeBtn = await people.findByRole("button", { name: "Remove Íris Valença" });
    await app.user.click(removeBtn);
    await screen.findByRole("alertdialog", { name: "Remove Íris Valença from the sector?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(removeBtn));

    // In-flight Add person locks the person picker so the failure is not lost.
    const add = await form("Add person");
    const personSelect = add.getByRole("combobox", { name: "Person" });
    await chooseOption(app, personSelect, "Tomás Eriksen");
    const heldAdd = server.hold("setSectorMember");
    server.force("setSectorMember", { kind: "error", status: 500, code: "internal" });
    await app.user.click(add.getByRole("button", { name: "Add person" }));
    expect(
      personSelect.hasAttribute("disabled") || personSelect.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    heldAdd.release();
    await add.findByText(/The server ran into a problem/i);
  });

  test("Escape puts the focus back on Revoke, and catalog connectors survive a custom failure", async () => {
    const { app, server } = await open("access", "usr_ana");
    const grants = await list("What it may use");
    const revokeBtn = await grants.findByRole("button", { name: "Revoke dbc_ledger" });
    await app.user.click(revokeBtn);
    await screen.findByRole("alertdialog", { name: "Revoke dbc_ledger?" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(revokeBtn));

    // A failed custom connector fetch keeps the loaded catalog connectors selectable.
    server.force("getConnectorCustom", { kind: "error", status: 500, code: "internal" }, 4);
    const add = await form("Grant");
    await chooseOption(app, add.getByRole("combobox", { name: "Kind" }), "Connector");
    expect(await add.findByRole("combobox", { name: "Resource" })).toBeDefined();
    expect(add.queryByRole("textbox", { name: "Resource" }) === null).toBe(true);
  });

  test("when catalog connectors fail and custom connectors are empty, Resource stays a manual ID input", async () => {
    // Connector is the kind the form starts on: the catalog fails from the first ask.
    const { app, server } = await open("access", "usr_ana", (_sectors, server) =>
      server.force("listConnectors", { kind: "error", status: 500, code: "internal" }, 4),
    );
    const add = await form("Grant");
    await chooseOption(app, add.getByRole("combobox", { name: "Kind" }), "Connector");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "listConnectors").length).toBe(4),
    );
    await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));
    expect(add.getByRole("textbox", { name: "Resource" })).toBeDefined();
    expect(add.queryByRole("combobox", { name: "Resource" }) === null).toBe(true);
  });
});
