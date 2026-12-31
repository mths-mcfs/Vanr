import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { WikiDraft, WikiPage } from "@vanr/contract";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;

type TrustState = {
  untrusted: boolean;
  untrustedReason: string | null;
  version?: number;
  locked?: boolean;
  editable?: boolean;
  draft?: WikiDraft | null;
  docStatus?: "draft" | "official" | "archived";
  officialVersion?: number | null;
  sectorId?: string | null;
};

type TrustCall = { parentVersion?: number };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function withWikiTrust(
  server: FakeServer,
  initial: TrustState,
  onPromote?: (
    body: TrustCall,
    state: TrustState,
    readPage: () => Promise<Record<string, unknown>>,
  ) => Response | Promise<Response | null> | null,
) {
  const state: TrustState = { ...initial };
  const calls: TrustCall[] = [];
  let listGets = 0;
  let failPageGets = false;
  const original = server.fetch.bind(server);

  server.fetch = (jar) => {
    const inner = original(jar);
    const apply = (data: Record<string, unknown>) => ({
      ...data,
      ...(state.untrusted && { untrusted: true, untrustedReason: state.untrustedReason }),
      ...(!state.untrusted && { untrusted: false, untrustedReason: null }),
      ...(state.version !== undefined && { version: state.version }),
      ...(state.locked !== undefined && { locked: state.locked }),
      ...(state.editable !== undefined && { editable: state.editable }),
      ...(state.draft !== undefined && { draft: state.draft }),
      ...(state.docStatus !== undefined && { docStatus: state.docStatus }),
      ...(state.officialVersion !== undefined && { officialVersion: state.officialVersion }),
      ...(state.sectorId !== undefined && { sectorId: state.sectorId }),
    });

    return async (url, init) => {
      const target = new URL(url, "https://vanr.test");
      const path = target.pathname.replace("/api/v1/workspaces/workspace_birchwood", "");
      const verb = (init.method ?? "GET").toUpperCase();

      if (verb === "GET" && path === "/wiki/pages") {
        listGets += 1;
        const res = await inner(url, init);
        if (!res.ok) return res;
        const data = (await res.json()) as { pages: Record<string, unknown>[] };
        return Response.json({
          pages: data.pages.map((page) => (page.slug === "press-checklist" ? apply(page) : page)),
        });
      }

      if (verb === "GET" && path === "/wiki/pages/press-checklist") {
        if (failPageGets) return Response.json({ error: { code: "internal" } }, { status: 500 });
        const res = await inner(url, init);
        if (!res.ok) return res;
        const data = (await res.json()) as Record<string, unknown>;
        return Response.json(apply(data));
      }

      if (verb === "GET" && path === "/sectors") return Response.json({ sectors: [] });
      if (verb === "GET" && /^\/sectors\/[^/]+\/members$/.test(path)) return Response.json({ members: [] });

      if (verb === "POST" && path === "/wiki/pages/press-checklist/promote-trust") {
        const body =
          typeof init.body === "string" && init.body !== "" ? (JSON.parse(init.body) as TrustCall) : {};
        calls.push(body);
        const pageUrl = target.href.replace(/\/promote-trust$/, "");
        const readPage = async () => {
          const res = await inner(pageUrl, { method: "GET" });
          return (await res.json()) as Record<string, unknown>;
        };
        const forced = await onPromote?.(body, state, readPage);
        if (forced != null) return forced;
        state.untrusted = false;
        state.untrustedReason = null;
        state.version = (state.version ?? 2) + 1;
        return Response.json(apply(await readPage()));
      }

      return inner(url, init);
    };
  };

  return {
    state,
    calls,
    getListGets: () => listGets,
    setFailPageGets: (next: boolean) => {
      failPageGets = next;
    },
  };
}

describe("untrusted wiki pages", () => {
  test("trusted page renders no warning banner", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: false, untrustedReason: null });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.queryByText("Unverified external content") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Mark as trusted" }) === null).toBe(true);
  });

  test("shows warning and reason, confirms trust promotion, calls endpoint, invalidates list, and removes banner", async () => {
    const server = newServer();
    const trust = withWikiTrust(server, {
      untrusted: true,
      untrustedReason: "base:db_external",
      version: 2,
    });
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });

    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.getByText("Source: base:db_external")).toBeDefined();
    const listGetsBefore = trust.getListGets();

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(trust.calls).toEqual([]);

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const reopen = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    await app.user.click(within(reopen).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ parentVersion: 2 }]));
    await waitFor(() => expect(screen.queryByText("Unverified external content") === null).toBe(true));
    await waitFor(() => expect(trust.getListGets()).toBeGreaterThan(listGetsBefore));
    expect(await screen.findByText("Press checklist marked as trusted")).toBeDefined();
  });

  test.each([
    ["null", null],
    ["whitespace-only", "   "],
  ])("omits source line when untrustedReason is %s", async (_label, untrustedReason) => {
    const server = newServer();
    withWikiTrust(server, { untrusted: true, untrustedReason });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.queryByText(/^Source:/) === null).toBe(true);
  });

  test("disables promotion while unpublished draft exists", async () => {
    const server = newServer();
    withWikiTrust(server, {
      untrusted: true,
      untrustedReason: "base:db_ext",
      draft: { dirty: true, editedAt: "2026-11-14T12:00:00.000Z", editors: [], parentVersion: 2 },
    });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByText("Unverified external content");
    expect(screen.getByRole("button", { name: "Mark as trusted" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText("Publish or discard your unpublished changes before marking this page as trusted."),
    ).toBeDefined();
  });

  test("dismisses confirmation dialog when page version changes while open", async () => {
    const server = newServer();
    const trust = withWikiTrust(server, {
      untrusted: true,
      untrustedReason: "wiki:imported",
      version: 2,
    });
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByText("Unverified external content");

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });

    trust.state.version = 3;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getWikiPage"),
      });
    });

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(trust.calls).toEqual([]);
  });

  test("dismisses confirmation dialog when edit permission is lost while open", async () => {
    const server = newServer();
    const trust = withWikiTrust(server, {
      untrusted: true,
      untrustedReason: "wiki:imported",
      version: 2,
      editable: true,
    });
    const app = await renderApp({ path: PAGE, signedInAs: "usr_iris", server });
    await screen.findByText("Unverified external content");

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });

    trust.state.locked = true;
    trust.state.editable = false;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getWikiPage"),
      });
    });

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(screen.queryByRole("button", { name: "Mark as trusted" }) === null).toBe(true);
    expect(trust.calls).toEqual([]);
  });

  test("keeps dialog open during pending submission and ignores duplicate confirm clicks", async () => {
    const server = newServer();
    const gate = deferred<Response>();
    const trust = withWikiTrust(
      server,
      { untrusted: true, untrustedReason: "base:db_ext", version: 2 },
      async (_body, state, readPage) => {
        const res = await gate.promise;
        if (res.ok) {
          state.untrusted = false;
          state.untrustedReason = null;
          state.version = 3;
          return Response.json({
            ...(await readPage()),
            untrusted: false,
            untrustedReason: null,
            version: 3,
          });
        }
        return res;
      },
    );
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByText("Unverified external content");

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark as trusted" });
    await app.user.click(confirmBtn);
    await waitFor(() => expect(trust.calls).toHaveLength(1));
    expect(screen.getByRole("alertdialog")).toBeDefined();
    await app.user.click(confirmBtn);
    await app.user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeDefined();
    expect(trust.calls).toHaveLength(1);

    await act(async () => {
      gate.resolve(Response.json({}));
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    await waitFor(() => expect(screen.queryByText("Unverified external content") === null).toBe(true));
  });

  test("does not let a delayed promotion response overwrite a newer cached wiki version", async () => {
    const server = newServer();
    const gate = deferred<Record<string, unknown>>();
    const trust = withWikiTrust(
      server,
      { untrusted: true, untrustedReason: "wiki:old", version: 2 },
      async () => Response.json(await gate.promise),
    );
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByText("Source: wiki:old");

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark as trusted" });
    await app.user.click(confirmBtn);
    await waitFor(() => expect(trust.calls).toEqual([{ parentVersion: 2 }]));

    const stalePromoted = {
      ...(app.runtime.queryClient.getQueriesData<WikiPage>({
        predicate: (query) => query.queryKey.includes("getWikiPage"),
      })[0]?.[1] as WikiPage),
      version: 3,
      untrusted: false,
      untrustedReason: null,
    };

    trust.state.version = 4;
    trust.state.untrusted = true;
    trust.state.untrustedReason = "wiki:newer";
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getWikiPage"),
      });
    });
    await screen.findByText("Source: wiki:newer");

    trust.setFailPageGets(true);
    await act(async () => {
      gate.resolve(stalePromoted);
    });

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.getByText("Source: wiki:newer")).toBeDefined();
    const cached = app.runtime.queryClient.getQueriesData<WikiPage>({
      predicate: (query) => query.queryKey.includes("getWikiPage"),
    })[0]?.[1];
    expect(cached?.version).toBe(4);
    expect(cached?.untrusted).toBe(true);
  });

  test("shows error on stale version conflict, refreshes version, and succeeds on retry", async () => {
    const server = newServer();
    let failedOnce = false;
    const trust = withWikiTrust(
      server,
      { untrusted: true, untrustedReason: "wiki:imported", version: 2 },
      (_body, state) => {
        if (failedOnce) return null;
        failedOnce = true;
        state.version = 3;
        return Response.json(
          { error: { code: "wiki.stale_draft", message: "Someone saved a newer version" } },
          { status: 409 },
        );
      },
    );
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByText("Unverified external content");

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    let dialog = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Someone saved a newer version first.");
    expect(screen.getByText("Unverified external content")).toBeDefined();
    await waitFor(() => expect(trust.state.version).toBe(3));

    await app.user.click(screen.getByRole("button", { name: "Mark as trusted" }));
    dialog = await screen.findByRole("alertdialog", { name: "Mark Press checklist as trusted?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ parentVersion: 2 }, { parentVersion: 3 }]));
    await waitFor(() => expect(screen.queryByText("Unverified external content") === null).toBe(true));
  });

  test("hides promotion button when page is locked for a non-admin member", async () => {
    const server = newServer();
    const checklist = server.wiki.pages.find((page) => page.slug === "press-checklist");
    if (checklist !== undefined) checklist.locked = true;
    withWikiTrust(server, { untrusted: true, untrustedReason: "wiki:raw-note", locked: true });
    await renderApp({ path: PAGE, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.getByText("Source: wiki:raw-note")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Mark as trusted" }) === null).toBe(true);
  });

  test("hides promotion button on a governed page when reader is not a governor", async () => {
    const server = newServer();
    withWikiTrust(server, {
      untrusted: true,
      untrustedReason: "base:db_ext",
      docStatus: "draft",
      officialVersion: 1,
      sectorId: "sec_ops",
    });
    await renderApp({ path: PAGE, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Mark as trusted" }) === null).toBe(true);
  });

  test("wiki index marks only untrusted pages", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: true, untrustedReason: "base:db_ext" });
    await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const tree = await screen.findByRole("navigation", { name: "Pages by folder" });
    const checklist = within(tree).getByRole("link", { name: /Press checklist/ });
    const holidays = within(tree).getByRole("link", { name: /Holidays/ });
    expect(within(checklist).getByRole("img", { name: "Unverified external content" })).toBeDefined();
    expect(within(holidays).queryByRole("img", { name: "Unverified external content" }) === null).toBe(true);
  });

  test("renders untrusted warning and promotion action in pt-BR", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: true, untrustedReason: "base:db_ext" });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", languages: ["pt-BR"], server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Conteúdo externo não verificado")).toBeDefined();
    expect(screen.getByText("Origem: base:db_ext")).toBeDefined();
    expect(screen.getByRole("button", { name: "Confirmar como confiável" })).toBeDefined();
  });
});
