// UI tests for Bases XLSX toolbar actions and lazy-loaded Cross-Base BI analytics panel.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { BI_ROW_CAP } from "./bi-engine.ts";

const W = "/workspace/workspace_birchwood";

describe("Bases XLSX toolbar and lazy-loaded BI analytics panel", () => {
  test("Base toolbar exposes Export XLSX / Import XLSX and sends format: xlsx on click", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    expect(screen.getByRole("button", { name: "Export CSV" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Export XLSX" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Import CSV" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Import XLSX" })).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Export XLSX" }));
    await waitFor(() => {
      const exportCall = server.calls.find((c) => c.method === "exportBaseTable");
      expect(exportCall).toBeDefined();
      expect((exportCall?.params as Record<string, unknown> | undefined)?.format).toBe("xlsx");
    });
  });

  test("opens lazy-loaded BiQueryPanel, paginates authorized cursors to BI_ROW_CAP, shows partial-result banner, and runs group/sum", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (!tasks) throw new Error("no seeded tasks base");

    // Seed 2,005 total rows so cursor pagination reaches BI_ROW_CAP (2,000) and triggers explicit partial labeling.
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

    await app.user.click(screen.getByRole("button", { name: "Analytics (BI)" }));
    const dialog = await screen.findByRole("dialog", { name: "Cross-base analytics (BI)" });

    // Explicit partial-result banner and badge appear when server total exceeds BI_ROW_CAP
    await within(dialog).findByText("Showing partial results");
    expect(within(dialog).getByText("Partial result")).toBeDefined();
    expect(within(dialog).getByText(/Tasks: loaded 2,000 of 2,005 rows/)).toBeDefined();

    // Group by Status and sum Hours
    const groupSelect = within(dialog).getByLabelText("Group by");
    await app.user.selectOptions(groupSelect, "left:status");
    const aggSelect = within(dialog).getByLabelText("Aggregation");
    await app.user.selectOptions(aggSelect, "sum");

    const table = await within(dialog).findByRole("table");
    expect(table.textContent).toContain("SUM(Hours)");
    expect(within(dialog).getByRole("button", { name: "Export CSV" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Export XLSX" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Bar chart" })).toBeDefined();

    // Switch to Bar chart mode and verify Recharts renders cleanly
    await app.user.click(within(dialog).getByRole("button", { name: "Bar chart" }));
    await within(dialog).findByText(/SUM\(Hours\) by Status/);
  });
});
