import { describe, expect, test } from "bun:test";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Base } from "@vanr/contract";
import { newServer, newTestRuntime, renderApp } from "../../../../test/app.tsx";
import { AppProviders } from "../../../app/context.tsx";
import BiQueryPanel from "./BiQueryPanel.tsx";
import { BI_ROW_CAP } from "./bi-engine.ts";
import { fromMore } from "./testing.ts";

const W = "/workspace/workspace_birchwood";

async function expectIdle(app: Awaited<ReturnType<typeof renderApp>>, item: string) {
  await app.user.click(screen.getByRole("button", { name: "More actions" }));
  expect((await screen.findByRole("menuitem", { name: item })).hasAttribute("data-disabled")).toBe(false);
  await app.user.keyboard("{Escape}");
}

describe("Bases XLSX toolbar and lazy-loaded BI analytics panel", () => {
  test("Base toolbar exposes Export XLSX / Import XLSX and uses binary HTTP endpoints (zero base64 JSON)", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    for (const name of ["Export CSV", "Export XLSX", "Import CSV", "Import XLSX"])
      expect(await screen.findByRole("menuitem", { name })).toBeDefined();
    await app.user.keyboard("{Escape}");

    const downloadedNames: string[] = [];
    const downloadedBlobs: Blob[] = [];
    const origClick = HTMLAnchorElement.prototype.click;
    const origCreateObjectUrl = URL.createObjectURL;
    HTMLAnchorElement.prototype.click = function () {
      downloadedNames.push(this.download);
    };
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) downloadedBlobs.push(obj);
      return "blob:fake-xlsx";
    };
    try {
      await fromMore(app, "Export XLSX");
      await waitFor(() => {
        const exportCall = server.calls.find((c) => c.method === "exportBaseTableXlsx");
        expect(exportCall).toBeDefined();
        expect(downloadedBlobs.length).toBeGreaterThan(0);
      });
      expect(server.calls.some((c) => c.method === "exportBaseTable")).toBe(false);
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
      URL.createObjectURL = origCreateObjectUrl;
    }

    const zipBytes = new Uint8Array(await (downloadedBlobs[0] as Blob).arrayBuffer());
    const zipText = new TextDecoder().decode(zipBytes);
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
    expect(zipText).toContain("xl/workbook.xml");
    expect(zipText).toContain("xl/worksheets/sheet1.xml");

    const xlsxInput = screen.getByLabelText("Import XLSX") as HTMLInputElement;
    const rowsBefore = tasks.rows.length;
    const sampleFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "tasks.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    await app.user.upload(xlsxInput, sampleFile);
    await waitFor(() => {
      const importCall = server.calls.find((c) => c.method === "importBaseTableXlsx");
      expect(importCall).toBeDefined();
    });
    expect(server.calls.some((c) => c.method === "importBaseTable")).toBe(false);
    expect(tasks.rows.length).toBe(rowsBefore + 1);
    await screen.findByText("1 rows added, 0 skipped.");

    const csvInput = screen.getByLabelText("Import CSV") as HTMLInputElement;
    const csvFile = new File(["Name\nRow A\nRow B"], "tasks.csv", { type: "text/csv" });
    await app.user.upload(csvInput, csvFile);
    await screen.findByText("2 rows added, 0 skipped.");
    expect(tasks.rows.length).toBe(rowsBefore + 3);
  });

  test("delayed earlier XLSX import response does not overwrite a newer completed CSV import banner", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    const rowsBefore = tasks.rows.length;
    const xlsxHold = server.hold("importBaseTableXlsx");

    const xlsxInput = screen.getByLabelText("Import XLSX") as HTMLInputElement;
    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "slow.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    await app.user.upload(xlsxInput, xlsxFile);
    await waitFor(() => expect(server.calls.some((c) => c.method === "importBaseTableXlsx")).toBe(true));

    const csvInput = screen.getByLabelText("Import CSV") as HTMLInputElement;
    const csvFile = new File(["Name\nFast A\nFast B"], "fast.csv", { type: "text/csv" });
    await app.user.upload(csvInput, csvFile);
    await screen.findByText("2 rows added, 0 skipped.");

    const getBaseBeforeRelease = server.calls.filter((c) => c.method === "getBase").length;
    xlsxHold.release();
    await waitFor(() => {
      expect(tasks.rows.length).toBe(rowsBefore + 3);
      expect(server.calls.filter((c) => c.method === "getBase").length).toBeGreaterThan(getBaseBeforeRelease);
    });
    await expectIdle(app, "Import XLSX");
    expect(screen.getByText("2 rows added, 0 skipped.")).toBeDefined();
    expect(screen.queryByText("1 rows added, 0 skipped.") === null).toBe(true);
  });

  test("overlapping CSV file.text() reads keep the newer selection's import banner even when the older read starts its mutation later", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    const rowsBefore = tasks.rows.length;
    let resolveSlowText: ((text: string) => void) | undefined;
    const slowCsv = new File(["Name\nOld 1"], "slow.csv", { type: "text/csv" });
    slowCsv.text = () =>
      new Promise<string>((resolve) => {
        resolveSlowText = resolve;
      });
    const fastCsv = new File(["Name\nNew 1\nNew 2\nNew 3"], "fast.csv", { type: "text/csv" });

    const csvHold = server.hold("importBaseTable");
    const csvInput = screen.getByLabelText("Import CSV") as HTMLInputElement;

    await app.user.upload(csvInput, slowCsv);
    await app.user.upload(csvInput, fastCsv);
    await waitFor(() => expect(server.calls.filter((c) => c.method === "importBaseTable")).toHaveLength(1));

    resolveSlowText?.("Name\nOld 1");
    await waitFor(() => expect(server.calls.filter((c) => c.method === "importBaseTable")).toHaveLength(2));

    csvHold.release();
    await waitFor(() => {
      expect(tasks.rows.length).toBe(rowsBefore + 4);
    });
    await expectIdle(app, "Import CSV");
    await screen.findByText("3 rows added, 0 skipped.");
    expect(screen.queryByText("1 rows added, 0 skipped.") === null).toBe(true);
  });

  test("Bases screen Import XLSX uploads raw binary File via importBaseXlsx (zero base64 JSON)", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${W}/bases`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "Bases" });

    const input = screen.getByTestId("bases-import-xlsx") as HTMLInputElement;
    const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "Revenue Q1.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    await app.user.upload(input, file);
    await waitFor(() => {
      const call = server.calls.find((c) => c.method === "importBaseXlsx");
      expect(call).toBeDefined();
      expect((call?.params as Record<string, unknown> | undefined)?.title).toBe("Revenue Q1");
    });
    expect(server.calls.some((c) => c.method === "importBase")).toBe(false);
  });

  test("opens lazy-loaded BiQueryPanel, paginates authorized cursors to BI_ROW_CAP, shows partial-result banner, and runs group/sum", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    const ana = { type: "person" as const, id: "usr_ana" };
    const extraCount = BI_ROW_CAP + 5 - tasks.rows.length;
    for (let i = 0; i < extraCount; i++) {
      server.bases.row(
        tasks,
        {
          [tasks.table.titlePropId]: `Task ${i + 1}`,
          status: i % 2 === 0 ? "todo" : "done",
          hours: 2,
        },
        ana,
      );
    }

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    await fromMore(app, "Analytics (BI)");
    const dialog = await screen.findByRole("dialog", { name: "Cross-base analytics (BI)" });

    await within(dialog).findByText("Showing partial results");
    expect(within(dialog).getByText("Partial result")).toBeDefined();
    expect(within(dialog).getByText(/Tasks: loaded 2,000 of 2,005 rows/)).toBeDefined();

    const groupSelect = within(dialog).getByLabelText("Group by");
    await app.user.selectOptions(groupSelect, "left:status");
    const aggSelect = within(dialog).getByLabelText("Aggregation");
    await app.user.selectOptions(aggSelect, "sum");

    const table = await within(dialog).findByRole("table");
    expect(table.textContent).toContain("SUM(Hours)");
    expect(within(dialog).getByRole("button", { name: "Export CSV" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Export XLSX" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Bar chart" })).toBeDefined();

    await app.user.click(within(dialog).getByRole("button", { name: "Bar chart" }));
    await within(dialog).findByText(/SUM\(Hours\) by Status/);

    const downloadedNames: string[] = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      downloadedNames.push(this.download);
    };
    try {
      await app.user.click(within(dialog).getByRole("button", { name: "Export CSV" }));
      await app.user.click(within(dialog).getByRole("button", { name: "Export XLSX" }));
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
    }
    expect(downloadedNames).toEqual([
      "Tasks-bi-partial-2000-of-2005.csv",
      "Tasks-bi-partial-2000-of-2005.xlsx",
    ]);
  });

  test("prunes stale secondary filters and groupBy when clearing secondary Base while keeping primary selections", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const projects = server.bases.bases[1];
    if (!tasks || !projects) throw new Error("missing seeded bases");

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    await fromMore(app, "Analytics (BI)");
    const dialog = await screen.findByRole("dialog", { name: "Cross-base analytics (BI)" });
    await within(dialog).findByRole("table");

    await app.user.selectOptions(within(dialog).getByLabelText("Join with base"), projects.id);
    await within(dialog).findByLabelText("Join type");

    const addFilter = within(dialog).getByRole("button", { name: "Add filter" });
    await app.user.click(addFilter);
    await app.user.click(addFilter);

    const col1 = within(dialog).getByLabelText("Column of filter 1");
    const col2 = within(dialog).getByLabelText("Column of filter 2");
    await app.user.selectOptions(col1, "left:status");
    await app.user.type(within(dialog).getByLabelText("Value of filter 1"), "Done");
    await app.user.selectOptions(col2, `right:${projects.table.titlePropId}`);
    await app.user.type(within(dialog).getByLabelText("Value of filter 2"), "Home");

    const groupSelect = within(dialog).getByLabelText("Group by") as HTMLSelectElement;
    await app.user.selectOptions(groupSelect, `right:${projects.table.titlePropId}`);
    expect(groupSelect.value).toBe(`right:${projects.table.titlePropId}`);

    // Clear secondary Base: secondary filter and secondary groupBy must be pruned, while primary filter stays!
    await app.user.selectOptions(within(dialog).getByLabelText("Join with base"), "");
    await waitFor(() => {
      expect(within(dialog).queryByLabelText("Column of filter 2") === null).toBe(true);
      expect(groupSelect.value).toBe("");
    });
    expect((within(dialog).getByLabelText("Column of filter 1") as HTMLSelectElement).value).toBe(
      "left:status",
    );
    expect((within(dialog).getByLabelText("Value of filter 1") as HTMLInputElement).value).toBe("Done");
  });

  test("defaults to activeTableId and exposes table selector for multi-table Bases", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const projects = server.bases.bases[1];
    if (!tasks || !projects) throw new Error("missing seeded bases");

    const { runtime } = newTestRuntime({
      path: `${W}/bases/${tasks.id}`,
      signedInAs: "usr_ana",
      server,
    });
    await runtime.api.client.api.createBaseView({
      workspaceId: "workspace_birchwood",
      baseId: tasks.id,
      body: { name: "Linked Projects", type: "table", tableId: projects.table.id },
    });
    const multiTableBase: Base = await runtime.api.client.api.getBase({
      workspaceId: "workspace_birchwood",
      baseId: tasks.id,
    });
    const user = userEvent.setup();
    render(
      <AppProviders runtime={runtime}>
        <BiQueryPanel
          workspaceId="workspace_birchwood"
          currentBase={multiTableBase}
          activeTableId={projects.table.id}
          onClose={() => {}}
        />
      </AppProviders>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Cross-base analytics (BI)" });
    const tableSelect = (await within(dialog).findByLabelText("Primary table")) as HTMLSelectElement;
    expect(tableSelect.value).toBe(projects.table.id);
    await waitFor(() => {
      const queriedTables = server.calls
        .filter((c) => c.method === "createBaseTableQuery")
        .map((c) => (c.params as Record<string, unknown>).tableId);
      expect(queriedTables).toContain(projects.table.id);
    });

    await user.selectOptions(tableSelect, tasks.table.id);
    await waitFor(() => expect(tableSelect.value).toBe(tasks.table.id));
    await waitFor(() => {
      const queriedTables = server.calls
        .filter((c) => c.method === "createBaseTableQuery")
        .map((c) => (c.params as Record<string, unknown>).tableId);
      expect(queriedTables).toContain(tasks.table.id);
    });
  });

  test("switches secondary Base without re-selecting previous secondary join keys while the new dataset loads", async () => {
    const server = newServer();
    const ana = { type: "person" as const, id: "usr_ana" };
    const tasks = server.bases.bases[0];
    const projects = server.bases.bases[1];
    if (!tasks || !projects) throw new Error("missing seeded bases");

    const notes = server.bases.make("workspace_birchwood", "Notes", ana, [
      { id: "hours", name: "Hours", type: "number" },
    ]);
    const notesTitleDef = notes.table.defs[0];
    if (notesTitleDef) notesTitleDef.name = "Note";
    server.bases.row(notes, { [notes.table.titlePropId]: "Sprint 1", hours: 2 }, ana);

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    await fromMore(app, "Analytics (BI)");
    const dialog = await screen.findByRole("dialog", { name: "Cross-base analytics (BI)" });
    await within(dialog).findByRole("table");

    const secondarySelect = within(dialog).getByLabelText("Join with base");
    await app.user.selectOptions(secondarySelect, notes.id);
    await waitFor(() => {
      expect((within(dialog).getByLabelText("Left key") as HTMLSelectElement).value).toBe("left:hours");
      expect((within(dialog).getByLabelText("Right key") as HTMLSelectElement).value).toBe("right:hours");
    });

    const pendingProjects = server.hold("getBase");
    await app.user.selectOptions(secondarySelect, projects.id);
    await waitFor(() => {
      expect(within(dialog).queryByLabelText("Left key") === null).toBe(true);
    });

    pendingProjects.release();
    await waitFor(() => {
      expect((within(dialog).getByLabelText("Left key") as HTMLSelectElement).value).toBe(
        `left:${tasks.table.titlePropId}`,
      );
      expect((within(dialog).getByLabelText("Right key") as HTMLSelectElement).value).toBe("right:tasks");
    });
  });
});
