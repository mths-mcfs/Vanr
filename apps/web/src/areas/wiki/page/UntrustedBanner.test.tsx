import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;

type TrustState = {
  untrusted: boolean;
  untrustedReason: string | null;
  version?: number;
  locked?: boolean;
  docStatus?: "draft" | "official" | "archived";
  officialVersion?: number | null;
  sectorId?: string | null;
};

type TrustCall = { parentVersion?: number };

function withWikiTrust(
  server: FakeServer,
  initial: TrustState,
  onPromote?: (body: TrustCall, state: TrustState) => Response | null,
) {
  const state: TrustState = { ...initial };
  const calls: TrustCall[] = [];
  let listGets = 0;
  const original = server.fetch.bind(server);

  server.fetch = (jar) => {
    const inner = original(jar);
    const apply = (data: Record<string, unknown>) => ({
      ...data,
      ...(state.untrusted && { untrusted: true, untrustedReason: state.untrustedReason }),
      ...(!state.untrusted && { untrusted: false, untrustedReason: null }),
      ...(state.version !== undefined && { version: state.version }),
      ...(state.locked !== undefined && { locked: state.locked }),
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
        const res = await inner(url, init);
        if (!res.ok) return res;
        const data = (await res.json()) as Record<string, unknown>;
        return Response.json(apply(data));
      }

      if (verb === "GET" && path === "/sectors") {
        return Response.json({ sectors: [] });
      }

      if (verb === "GET" && /^\/sectors\/[^/]+\/members$/.test(path)) {
        return Response.json({ members: [] });
      }

      if (verb === "POST" && path === "/wiki/pages/press-checklist/promote-trust") {
        const body =
          typeof init.body === "string" && init.body !== "" ? (JSON.parse(init.body) as TrustCall) : {};
        calls.push(body);
        const forced = onPromote?.(body, state) ?? null;
        if (forced !== null) return forced;
        state.untrusted = false;
        state.untrustedReason = null;
        state.version = (state.version ?? 2) + 1;
        const pageUrl = target.href.replace(/\/promote-trust$/, "");
        const res = await inner(pageUrl, { method: "GET" });
        if (!res.ok) return res;
        const data = (await res.json()) as Record<string, unknown>;
        return Response.json(apply(data));
      }

      return inner(url, init);
    };
  };

  return { state, calls, getListGets: () => listGets };
}

describe("untrusted wiki pages", () => {
  test("trusted page renders no warning banner", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: false, untrustedReason: null });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.queryByText("Unverified external content")).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark as trusted" })).toBeNull();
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
    await app.user.click(within(dialog).getByRole("button", { name: "Mark as trusted" }));

    await waitFor(() => expect(trust.calls).toEqual([{ parentVersion: 2 }]));
    await waitFor(() => expect(screen.queryByText("Unverified external content")).toBeNull());
    await waitFor(() => expect(trust.getListGets()).toBeGreaterThan(listGetsBefore));
    expect(await screen.findByText("Press checklist marked as trusted")).toBeDefined();
  });

  test("omits source line when untrustedReason is null", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: true, untrustedReason: null });
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.queryByText(/^Source:/)).toBeNull();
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
    await waitFor(() => expect(screen.queryByText("Unverified external content")).toBeNull());
  });

  test("hides promotion button when page is locked for a non-admin member", async () => {
    const server = newServer();
    const checklist = server.wiki.pages.find((page) => page.slug === "press-checklist");
    if (checklist !== undefined) checklist.locked = true;
    withWikiTrust(server, { untrusted: true, untrustedReason: "wiki:raw-note", locked: true });
    await renderApp({ path: PAGE, signedInAs: "usr_jonas", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.getByText("Source: wiki:raw-note")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Mark as trusted" })).toBeNull();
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
    await renderApp({ path: PAGE, signedInAs: "usr_jonas", server });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    expect(screen.getByText("Unverified external content")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Mark as trusted" })).toBeNull();
  });

  test("wiki index marks only untrusted pages", async () => {
    const server = newServer();
    withWikiTrust(server, { untrusted: true, untrustedReason: "base:db_ext" });
    await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const tree = await screen.findByRole("navigation", { name: "Pages by folder" });
    const checklist = within(tree).getByRole("link", { name: /Press checklist/ });
    const holidays = within(tree).getByRole("link", { name: /Holidays/ });
    expect(within(checklist).getByRole("img", { name: "Unverified external content" })).toBeDefined();
    expect(within(holidays).queryByRole("img", { name: "Unverified external content" })).toBeNull();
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
