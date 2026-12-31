import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { BaseQueryResult, ResultOf } from "@vanr/client";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { switchView } from "./testing.ts";

const W = "/workspace/workspace_birchwood";

type TrustCall = { rowId: string; parentVersion?: number };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function withBaseTrust(
  server: FakeServer,
  baseIndex: number,
  targetRowId: string,
  onPromote?: (body: TrustCall) => Response | Promise<Response | null> | null,
) {
  const base = server.bases.bases[baseIndex];
  const row = base?.rows.find((each) => each.id === targetRowId);
  if (base === undefined || row === undefined) throw new Error("missing seeded row");
  row.untrusted = true;
  row.body = "Imported notes.";
  const calls: TrustCall[] = [];
  const updateCalls: { parentVersion?: number }[] = [];
  let queryPosts = 0;
  let failReads = false;
  const original = server.fetch.bind(server);

  server.fetch = (jar) => {
    const inner = original(jar);
    return async (url, init) => {
      const target = new URL(url, "https://vanr.test");
      const path = target.pathname.replace(`/api/v1/workspaces/workspace_birchwood/bases/${base.id}`, "");
      const verb = (init.method ?? "GET").toUpperCase();

      if (verb === "POST" && /^\/tables\/[^/]+\/query$/.test(path)) {
        if (failReads) return Response.json({ error: { code: "internal" } }, { status: 500 });
        queryPosts += 1;
        return inner(url, init);
      }

      if (verb === "GET" && /^\/rows\/[^/]+$/.test(path) && failReads) {
        return Response.json({ error: { code: "internal" } }, { status: 500 });
      }

      if (verb === "PATCH" && /^\/rows\/[^/]+$/.test(path)) {
        const body =
          typeof init.body === "string" && init.body !== ""
            ? (JSON.parse(init.body) as { parentVersion?: number })
            : {};
        updateCalls.push(body);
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
        const forced = await onPromote?.(call);
        if (forced != null) return forced;
        const found = base.rows.find((each) => each.id === rowId);
        if (found === undefined) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        found.untrusted = false;
        found.version += 1;
        const { body: _body, ...rest } = found;
        return Response.json({ ...rest, computed: {} });
      }

      return inner(url, init);
    };
  };

  return {
    base,
    row,
    calls,
    updateCalls,
    getQueryPosts: () => queryPosts,
    setFailReads: (next: boolean) => {
      failReads = next;
    },
  };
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
    expect(screen.queryByText("Unverified") === null).toBe(true);
    expect(within(panel).queryByText("Unverified external content") === null).toBe(true);
    expect(within(panel).queryByRole("button", { name: "Mark as trusted" }) === null).toBe(true);
  });

  test("shows badge on table, promotes from drawer, cancels cleanly, and preserves body and linked rows", async () => {
    const server = newServer();
    const projects = server.bases.bases[1];
    const home = projects?.rows[0];
    if (projects === undefined || home === undefined) throw new Error("no seeded projects base");
    const trust = withBaseTrust(server, 1, home.id);
    const app = await renderApp({ path: `${W}/bases/${projects.id}`, signedInAs: "usr_ana", server });

    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(within(grid).getByText("Unverified")).toBeDefined();

    await app.user.click(within(grid).getByRole("button", { name: "Open Home" }));
    const panel = await screen.findByRole("dialog", { name: "Row" });
    expect(await within(panel).findByText("Unverified external content")).toBeDefined();
    expect(within(panel).getByRole("button", { name: "Tasks of Home" }).textContent).toBe("Wash, Dry");
    const bodyInput = within(panel).getByRole("textbox", { name: "Page text" }) as HTMLTextAreaElement;
    expect(bodyInput.value).toBe("Imported notes.");
    const queriesBefore = trust.getQueryPosts();

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const cancelled = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(cancelled).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(trust.calls).toEqual([]);

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ rowId: home.id, parentVersion: 1 }]));
    await waitFor(() => expect(within(panel).queryByText("Unverified external content") === null).toBe(true));
    await waitFor(() => expect(within(grid).queryByText("Unverified") === null).toBe(true));
    await waitFor(() => expect(trust.getQueryPosts()).toBeGreaterThan(queriesBefore));
    expect(bodyInput.value).toBe("Imported notes.");
    expect(within(panel).getByRole("button", { name: "Tasks of Home" }).textContent).toBe("Wash, Dry");
    const cached = app.runtime.queryClient.getQueriesData<ResultOf<"getBaseRow">>({
      predicate: (query) => query.queryKey.includes("getBaseRow"),
    })[0]?.[1];
    expect(Object.keys(cached?.linked ?? {})).toHaveLength(2);
    expect(await screen.findByText("Row marked as trusted")).toBeDefined();
  });

  test("shows unverified badge in list, gallery, and board views and promotes from full-page row screen", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    tasks.views.push(
      {
        id: "dbv_list",
        databaseId: tasks.id,
        tableId: tasks.table.id,
        name: "List",
        type: "list",
        position: "1",
        config: {},
      },
      {
        id: "dbv_gallery",
        databaseId: tasks.id,
        tableId: tasks.table.id,
        name: "Gallery",
        type: "gallery",
        position: "2",
        config: {},
      },
      {
        id: "dbv_board",
        databaseId: tasks.id,
        tableId: tasks.table.id,
        name: "Board",
        type: "board",
        position: "3",
        config: { groupBy: { prop: "status" } },
      },
    );
    const trust = withBaseTrust(server, 0, wash.id);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });

    for (const viewName of ["List", "Gallery"]) {
      await switchView(app, viewName);
      const list = await screen.findByRole("list", { name: viewName });
      const [washItem, dryItem] = within(list).getAllByRole("listitem");
      expect(washItem !== undefined && within(washItem).getByText("Unverified")).toBeTruthy();
      expect(dryItem !== undefined && within(dryItem).queryByText("Unverified") === null).toBe(true);
    }

    await switchView(app, "Board");
    const board = await screen.findByRole("region", { name: "Board" });
    const washCard = within(board).getByRole("button", { name: "Wash" }).closest("li");
    const dryCard = within(board).getByRole("button", { name: "Dry" }).closest("li");
    expect(washCard !== null && within(washCard).getByText("Unverified")).toBeTruthy();
    expect(dryCard !== null && within(dryCard).queryByText("Unverified") === null).toBe(true);

    await app.user.click(within(board).getByRole("button", { name: "Wash" }));
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    expect(await screen.findByRole("link", { name: /Back to Tasks/ })).toBeDefined();
    expect(await screen.findByText("Unverified external content")).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));
    await waitFor(() => expect(screen.queryByText("Unverified external content") === null).toBe(true));
  });

  test.each([
    ["body", "Page text"],
    ["title", "Title"],
  ])("disables promotion while unsaved %s edits are present", async (_kind, fieldName) => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    withBaseTrust(server, 0, wash.id);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const field = await within(panel).findByRole("textbox", { name: fieldName });
    await app.user.type(field, " Draft");
    expect(within(panel).getByRole("button", { name: "Mark as trusted" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(within(panel).getByText("Save your changes before marking this row as trusted.")).toBeDefined();
  });

  test("dismisses confirmation dialog when row version changes while open", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    const trust = withBaseTrust(server, 0, wash.id);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByText("Unverified external content");

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });

    trust.row.version = 2;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getBaseRow"),
      });
    });

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(trust.calls).toEqual([]);
  });

  test("keeps dialog open during pending submission and ignores duplicate confirm clicks", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    const gate = deferred<Record<string, unknown>>();
    const trust = withBaseTrust(server, 0, wash.id, async () => Response.json(await gate.promise));
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByText("Unverified external content");

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark as trusted" });
    await app.user.click(confirmBtn);
    await waitFor(() => expect(trust.calls).toHaveLength(1));
    expect(screen.getByRole("alertdialog")).toBeDefined();
    await app.user.click(confirmBtn);
    await app.user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeDefined();
    expect(trust.calls).toHaveLength(1);

    wash.untrusted = false;
    wash.version = 2;
    const { body: _body, ...rest } = wash;
    await act(async () => {
      gate.resolve({ ...rest, computed: {} });
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    await waitFor(() => expect(within(panel).queryByText("Unverified external content") === null).toBe(true));
  });

  test("does not let a delayed promotion response overwrite a newer row version in cache or savedRef", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    const gate = deferred<Record<string, unknown>>();
    const trust = withBaseTrust(server, 0, wash.id, async () => Response.json(await gate.promise));
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByText("Unverified external content");

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));
    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));

    const { body: _body, ...rest } = wash;
    const stalePromoted = { ...rest, version: 2, untrusted: false, computed: {} };

    wash.version = 3;
    wash.untrusted = true;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey.includes("getBaseRow") || query.queryKey.includes("createBaseTableQuery"),
      });
    });

    await waitFor(() => {
      const cached = app.runtime.queryClient.getQueriesData<ResultOf<"getBaseRow">>({
        predicate: (query) => query.queryKey.includes("getBaseRow"),
      })[0]?.[1];
      expect(cached?.version).toBe(3);
    });

    trust.setFailReads(true);
    await act(async () => {
      gate.resolve(stalePromoted);
    });

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(within(panel).getByText("Unverified external content")).toBeDefined();
    const cachedRow = app.runtime.queryClient.getQueriesData<ResultOf<"getBaseRow">>({
      predicate: (query) => query.queryKey.includes("getBaseRow"),
    })[0]?.[1];
    expect(cachedRow?.version).toBe(3);
    expect(cachedRow?.untrusted).toBe(true);
    const cachedTable = app.runtime.queryClient.getQueriesData<{ pages: BaseQueryResult[] }>({
      predicate: (query) => query.queryKey.includes("createBaseTableQuery"),
    })[0]?.[1];
    const rowInTable = cachedTable?.pages.flatMap((page) => page.rows).find((each) => each.id === wash.id);
    expect(rowInTable?.version).toBe(3);
    expect(rowInTable?.untrusted).toBe(true);

    const bodyInput = within(panel).getByRole("textbox", { name: "Page text" });
    await app.user.type(bodyInput, " updated");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(trust.updateCalls).toHaveLength(1));
    expect(trust.updateCalls[0]?.parentVersion).toBe(3);
  });

  test("clears stale draft origin after edit, manual revert, and promotion before next save", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    const trust = withBaseTrust(server, 0, wash.id);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const bodyInput = (await within(panel).findByRole("textbox", {
      name: "Page text",
    })) as HTMLTextAreaElement;
    expect(bodyInput.value).toBe("Imported notes.");

    await app.user.type(bodyInput, "x");
    expect(within(panel).getByRole("button", { name: "Mark as trusted" }).hasAttribute("disabled")).toBe(
      true,
    );
    await app.user.type(bodyInput, "{Backspace}");
    expect(bodyInput.value).toBe("Imported notes.");
    expect(within(panel).getByRole("button", { name: "Mark as trusted" }).hasAttribute("disabled")).toBe(
      false,
    );

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));
    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));
    await waitFor(() => expect(within(panel).queryByText("Unverified external content") === null).toBe(true));

    await app.user.type(bodyInput, " revised");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(trust.updateCalls).toHaveLength(1));
    expect(trust.updateCalls[0]?.parentVersion).toBe(2);
    await waitFor(() => expect(wash.body).toBe("Imported notes. revised"));
    expect(wash.version).toBe(3);
  });

  test("does not merge old row detail across a promotion version gap when refetch fails", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    let trust!: ReturnType<typeof withBaseTrust>;
    trust = withBaseTrust(server, 0, wash.id, () => {
      wash.untrusted = false;
      wash.version = 3;
      wash.body = "Concurrent edit.";
      trust.setFailReads(true);
      const { body: _body, ...rest } = wash;
      return Response.json({ ...rest, computed: {} });
    });
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await within(panel).findByText("Unverified external content");

    await app.user.click(within(panel).getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark this row as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));
    await waitFor(() => expect(trust.calls).toEqual([{ rowId: wash.id, parentVersion: 1 }]));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));

    const cachedRow = app.runtime.queryClient.getQueriesData<ResultOf<"getBaseRow">>({
      predicate: (query) => query.queryKey.includes("getBaseRow"),
    })[0]?.[1];
    expect(cachedRow?.version).toBe(1);
    expect(cachedRow?.body).toBe("Imported notes.");

    const cachedTable = app.runtime.queryClient.getQueriesData<{ pages: BaseQueryResult[] }>({
      predicate: (query) => query.queryKey.includes("createBaseTableQuery"),
    })[0]?.[1];
    const rowInTable = cachedTable?.pages.flatMap((page) => page.rows).find((each) => each.id === wash.id);
    expect(rowInTable?.version).toBe(3);
    expect(rowInTable?.untrusted).toBe(false);

    const bodyInput = within(panel).getByRole("textbox", { name: "Page text" });
    await app.user.type(bodyInput, " overwritten?");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(trust.updateCalls).toHaveLength(1));
    expect(trust.updateCalls[0]?.parentVersion).toBe(1);
    expect(wash.body).toBe("Concurrent edit.");
  });

  test("shows error on 409 row conflict, refreshes version, and retries cleanly", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    let failedOnce = false;
    const trust = withBaseTrust(server, 0, wash.id, () => {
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
    await waitFor(() => expect(within(panel).queryByText("Unverified external content") === null).toBe(true));
  });

  test("renders badge and banner in pt-BR", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (tasks === undefined || wash === undefined) throw new Error("no seeded base");
    withBaseTrust(server, 0, wash.id);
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
