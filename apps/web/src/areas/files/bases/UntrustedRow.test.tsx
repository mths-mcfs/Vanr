import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { switchView } from "./testing.ts";

const W = "/workspace/workspace_birchwood";

type TrustCall = { rowId: string; parentVersion?: number };

function withBaseTrust(
  server: FakeServer,
  targetRowId: string,
  onPromote?: (body: TrustCall) => Response | null,
) {
  const tasks = server.bases.bases[0];
  const row = tasks?.rows.find((each) => each.id === targetRowId);
  if (tasks === undefined || row === undefined) throw new Error("missing seeded row");
  row.untrusted = true;
  row.body = "Imported notes.";
  const calls: TrustCall[] = [];
  let queryPosts = 0;
  const original = server.fetch.bind(server);

  server.fetch = (jar) => {
    const inner = original(jar);
    return async (url, init) => {
      const target = new URL(url, "https://vanr.test");
      const path = target.pathname.replace(`/api/v1/workspaces/workspace_birchwood/bases/${tasks.id}`, "");
      const verb = (init.method ?? "GET").toUpperCase();

      if (verb === "POST" && /^\/tables\/[^/]+\/query$/.test(path)) {
        queryPosts += 1;
        return inner(url, init);
      }

      const match = /^\/rows\/([^/]+)\/promote-trust$/.exec(path);
      if (verb === "POST" && match !== null) {
        const rowId = match[1] ?? "";
        const body =
          typeof init.body === "string" && init.body !== ""
            ? (JSON.parse(init.body) as { parentVersion?: number })
            : {};
        const call: TrustCall = {
          rowId,
          ...(body.parentVersion !== undefined && { parentVersion: body.parentVersion }),
        };
        calls.push(call);
        const forced = onPromote?.(call) ?? null;
        if (forced !== null) return forced;
        const found = tasks.rows.find((each) => each.id === rowId);
        if (found === undefined) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        found.untrusted = false;
        found.version += 1;
        const { body: _body, ...rest } = found;
        return Response.json({ ...rest, computed: {} });
      }

      return inner(url, init);
    };
  };

  return { tasks, row, calls, getQueryPosts: () => queryPosts };
}

describe("untrusted base rows", () => {
  test("trusted rows render no badge and no detail banner", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    await renderApp({ path: `${W}/bases/${tasks.id}?row=${wash.id}`, signedInAs: "usr_ana", server });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByRole("textbox", { name: "Title" });
    expect(screen.queryByText("Unverified")).toBeNull();
    expect(within(panel).queryByText("Unverified external content")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Mark as trusted" })).toBeNull();
  });

  test("shows badge on table and list, banner in drawer, promotes trust, clears both, and keeps body", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    const dry = tasks?.rows[1];
    if (tasks === undefined || wash === undefined || dry === undefined) throw new Error("no seeded base");
    const trust = withBaseTrust(server, wash.id);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });

    const grid = await screen.findByRole("table", { name: "Grid" });
    const washRow = within(grid).getByRole("textbox", { name: "Name of Wash" }).closest("tr");
    const dryRow = within(grid).getByRole("textbox", { name: "Name of Dry" }).closest("tr");
    expect(washRow !== null && within(washRow).getByText("Unverified")).toBeTruthy();
    expect(dryRow !== null && within(dryRow).queryByText("Unverified")).toBeNull();

    await app.user.click(within(grid).getByRole("button", { name: "Open Wash" }));
    const panel = await screen.findByRole("dialog", { name: "Row" });
    expect(await within(panel).findByText("Unverified external content")).toBeDefined();
    const bodyInput = within(panel).getByRole("textbox", { name: "Page text" }) as HTMLTextAreaElement;
    expect(bodyInput.value).toBe("Imported notes.");
    const queriesBefore = trust.getQueryPosts();

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));
    await waitFor(() => expect(within(panel).queryByText("Unverified external content")).toBeNull());
    await waitFor(() => expect(within(grid).queryByText("Unverified")).toBeNull());
    await waitFor(() => expect(trust.getQueryPosts()).toBeGreaterThan(queriesBefore));
    expect(bodyInput.value).toBe("Imported notes.");
    expect(await screen.findByText("Row marked as trusted")).toBeDefined();
  });

  test("shows unverified badge in list view and promotes trust from full-page row screen", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    tasks.views.push({
      id: "dbv_list",
      databaseId: tasks.id,
      tableId: tasks.table.id,
      name: "List",
      type: "list",
      position: "1",
      config: {},
    });
    const trust = withBaseTrust(server, wash.id);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await switchView(app, "List");
    const list = await screen.findByRole("list", { name: "List" });
    const [washItem, dryItem] = within(list).getAllByRole("listitem");
    expect(washItem !== undefined && within(washItem).getByText("Unverified")).toBeTruthy();
    expect(dryItem !== undefined && within(dryItem).queryByText("Unverified")).toBeNull();

    await app.user.click(within(washItem as HTMLElement).getByRole("button", { name: "Wash" }));
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    expect(await screen.findByRole("link", { name: /Back to Tasks/ })).toBeDefined();
    expect(await screen.findByText("Unverified external content")).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));
    await waitFor(() => expect(screen.queryByText("Unverified external content")).toBeNull());
  });

  test("disables promotion while unsaved edits are present", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    withBaseTrust(server, wash.id);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = await within(panel).findByRole("textbox", { name: "Page text" });
    await app.user.type(body, " Draft");
    expect(within(panel).getByRole("button", { name: "Mark as trusted" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(within(panel).getByText("Save your changes before marking this row as trusted.")).toBeDefined();
  });

  test("shows error on 409 row conflict, refreshes version, and retries cleanly", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    let failedOnce = false;
    const trust = withBaseTrust(server, wash.id, () => {
      if (failedOnce) return null;
      failedOnce = true;
      wash.version = 2;
      return Response.json(
        { error: { code: "base.row_conflict", message: "Someone saved this row after you read it" } },
        { status: 409 },
      );
    });
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByText("Unverified external content");

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    let dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    const alert = await within(panel).findByRole("alert");
    expect(alert.textContent).toContain("Someone changed this row first.");
    await waitFor(() => expect(trust.row.version).toBe(2));

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() =>
      expect(trust.calls).toEqual([
        { rowId: wash.id, parentVersion: 1 },
        { rowId: wash.id, parentVersion: 2 },
      ]),
    );
    await waitFor(() => expect(within(panel).queryByText("Unverified external content")).toBeNull());
  });

  test("renders badge and banner in pt-BR", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    withBaseTrust(server, wash.id);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}`,
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
      server,
    });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(within(grid).getByText("Não verificada")).toBeDefined();
    await app.user.click(within(grid).getByRole("button", { name: "Abrir Wash" }));
    const panel = await screen.findByRole("dialog", { name: "Linha" });
    expect(await within(panel).findByText("Conteúdo externo não verificado")).toBeDefined();
    expect(within(panel).getByRole("button", { name: "Confirmar como confiável" })).toBeDefined();
  });
});
