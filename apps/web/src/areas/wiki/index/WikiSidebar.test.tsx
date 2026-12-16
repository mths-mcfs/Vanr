// The wiki sidebar tree in the Knowledge column: quick filter, deduplicated favorites and pinned
// pages, nested parentId tree with workspace-scoped persistence and active-page auto-expansion,
// instant `+` creation (including restricted parent access inheritance and lock gating),
// `@dnd-kit/react` drag-and-drop with cycle guard, optimistic update and rollback on error, and
// bundle isolation from the wiki editor.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { FakePage } from "../../../../dev/fake-wiki.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { STORAGE_KEYS } from "../../../platform/storage.ts";

const HOME = "/workspace/workspace_birchwood";
const WIKI = `${HOME}/wiki`;
const sidebar = () => screen.findByRole("complementary", { name: "Workspace sidebar" });
const wikiSlot = async () => within(await sidebar()).findByRole("region", { name: "Wiki" });

function makePage(overrides: Partial<FakePage> & { title: string; slug: string }): FakePage {
  return {
    workspaceId: "workspace_birchwood",
    id: overrides.id ?? `pg_${overrides.slug}`,
    folder: "",
    tags: [],
    altTitles: [],
    props: {},
    pinned: false,
    locked: false,
    parentId: null,
    sortOrder: null,
    icon: null,
    deletedAt: null,
    deletedBy: null,
    versions: [
      {
        version: 1,
        title: overrides.title,
        body: "Content.",
        author: { type: "person", id: "usr_ana" },
        at: "2026-11-10T10:00:00.000Z",
        note: null,
      },
    ],
    ...overrides,
  };
}

function serverWithHierarchy() {
  const server = newServer();
  server.wiki.pages = [
    makePage({
      id: "pg_handbook",
      slug: "handbook",
      title: "Handbook",
      icon: "📘",
      pinned: true,
      favoritedBy: ["usr_ana"],
      sortOrder: 1000,
    }),
    makePage({
      id: "pg_onboarding",
      slug: "onboarding",
      title: "Onboarding",
      parentId: "pg_handbook",
      sortOrder: 1000,
    }),
    makePage({
      id: "pg_setup",
      slug: "laptop-setup",
      title: "Laptop setup",
      parentId: "pg_onboarding",
      sortOrder: 1000,
    }),
    makePage({
      id: "pg_policies",
      slug: "policies",
      title: "Policies",
      pinned: true,
      locked: true,
      sortOrder: 2000,
    }),
    makePage({
      id: "pg_secrets",
      slug: "founder-notes",
      title: "Founder notes",
      folder: "Private",
      access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
      sortOrder: 3000,
    }),
  ];
  return server;
}

describe("wiki sidebar bundle isolation (#386)", () => {
  test("sidebar-slot.ts and WikiSidebar.tsx never import Milkdown, ProseMirror, Yjs, Hocuspocus, Page, or Editor", () => {
    const files = [
      readFileSync(join(import.meta.dir, "../sidebar-slot.ts"), "utf8"),
      readFileSync(join(import.meta.dir, "./WikiSidebar.tsx"), "utf8"),
      readFileSync(join(import.meta.dir, "./tree.ts"), "utf8"),
    ];
    const forbidden = [
      /@milkdown\//,
      /prosemirror/i,
      /\byjs\b/,
      /hocuspocus/i,
      /["']\.\.?\/page\/Page/,
      /["']\.\.?\/editor\/Editor/,
      /WhiteboardDialog/,
    ];
    for (const source of files) {
      const imports = source
        .split("\n")
        .filter((line) => /^\s*(import|export)\b/.test(line))
        .join("\n");
      for (const pattern of forbidden) {
        expect(imports).not.toMatch(pattern);
      }
    }
  });
});

describe("WikiSidebar", () => {
  test("renders deduplicated favorites & pinned section and loads inside other Knowledge screens", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: `${HOME}/files`, signedInAs: "usr_ana", server });
    const slot = await wikiSlot();
    const favRegion = await within(slot).findByRole("region", { name: "Favorites & pinned" });
    const favLinks = within(favRegion).getAllByRole("link");
    // Handbook is both favorited AND pinned: appears once, before pinned-only Policies.
    expect(favLinks.map((link) => link.textContent)).toEqual(["📘Handbook", "Policies"]);

    await app.user.click(within(favRegion).getByRole("link", { name: /Handbook/ }));
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/handbook`));
  });

  test("auto-expands ancestors of the active page, marks aria-current, and persists expansion per workspace", async () => {
    const server = serverWithHierarchy();
    const first = await renderApp({ path: `${WIKI}/laptop-setup`, signedInAs: "usr_ana", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    const activeLink = await within(pagesRegion).findByRole("link", { name: "Laptop setup" });
    expect(activeLink.getAttribute("aria-current")).toBe("page");
    expect(
      within(pagesRegion).getByRole("button", { name: "Collapse Handbook" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      within(pagesRegion).getByRole("button", { name: "Collapse Onboarding" }).getAttribute("aria-expanded"),
    ).toBe("true");

    const stored = first.runtime.store.getItem(`${STORAGE_KEYS.wikiTreeExpanded}.workspace_birchwood`);
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored ?? "[]")).toEqual(expect.arrayContaining(["pg_handbook", "pg_onboarding"]));

    // Manually collapsing Onboarding persists across remounts when opening the wiki index.
    await first.user.click(within(pagesRegion).getByRole("button", { name: "Collapse Onboarding" }));
    expect(within(pagesRegion).queryByRole("link", { name: "Laptop setup" })).toBeNull();
    const store = first.runtime.store;
    first.unmount();

    await renderApp({ path: WIKI, signedInAs: "usr_ana", server, store });
    const reloaded = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    expect(await within(reloaded).findByRole("link", { name: "Onboarding" })).toBeDefined();
    expect(within(reloaded).queryByRole("link", { name: "Laptop setup" })).toBeNull();
  });

  test("filters nested pages inline keeping ancestors visible and clears cleanly", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    // Collapsed initially on /wiki: deeply nested Laptop setup is hidden.
    expect(within(pagesRegion).queryByRole("link", { name: "Laptop setup" })).toBeNull();

    const filter = within(slot).getByRole("searchbox", { name: "Filter pages" });
    await app.user.type(filter, "laptop");
    expect(await within(pagesRegion).findByRole("link", { name: "Laptop setup" })).toBeDefined();
    expect(within(pagesRegion).getByRole("link", { name: /Handbook/ })).toBeDefined();
    expect(within(pagesRegion).getByRole("link", { name: "Onboarding" })).toBeDefined();
    expect(within(pagesRegion).queryByRole("link", { name: "Policies" })).toBeNull();

    await app.user.clear(filter);
    await app.user.type(filter, "zzzz-no-match");
    expect(await within(slot).findByText("No matching pages")).toBeDefined();

    await app.user.click(within(slot).getByRole("button", { name: "Clear filter" }));
    expect(await within(pagesRegion).findByRole("link", { name: "Policies" })).toBeDefined();
  });

  test("creates root pages and subpages instantly, guards double-clicks, inherits restricted access, and hides locked controls for non-admins", async () => {
    const server = serverWithHierarchy();
    // Non-admin (usr_iris) sees Policies (locked) without subpage `+` or drag handle.
    const memberApp = await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const memberPages = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(memberPages).findByRole("link", { name: "Policies" });
    expect(within(memberPages).queryByRole("button", { name: "Add subpage to Policies" })).toBeNull();
    expect(within(memberPages).queryByRole("button", { name: "Move Policies" })).toBeNull();
    expect(within(memberPages).getByRole("button", { name: "Add subpage to Handbook" })).toBeDefined();
    memberApp.unmount();

    // Admin (usr_ana) creates root page with double-click guard.
    const adminApp = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const adminPages = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    const held = server.hold("createWikiPage");
    const rootPlus = within(adminPages).getByRole("button", { name: "New wiki page" });
    await adminApp.user.click(rootPlus);
    await adminApp.user.click(rootPlus);
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
    held.release();
    await waitFor(() => expect(adminApp.address()).toBe(`${WIKI}/untitled?mode=edit`));

    // Creating a subpage under a restricted page inherits folder and private access.
    await adminApp.user.click(within(adminPages).getByRole("button", { name: "Expand Private" }));
    await adminApp.user.click(
      await within(adminPages).findByRole("button", { name: "Add subpage to Founder notes" }),
    );
    await waitFor(() => expect(adminApp.address()).toBe(`${WIKI}/untitled-2?mode=edit`));
    const createdChild = server.wiki.pages.find((page) => page.slug === "untitled-2");
    expect(createdChild?.parentId).toBe("pg_secrets");
    expect(createdChild?.folder).toBe("Private");
    expect(createdChild?.access).toEqual({ kind: "private", userIds: ["usr_ana"], agentIds: [] });
  });

  test("dblClick on root, folder, and subpage + buttons creates only one page even on fast responses (S1)", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: /Handbook/ });

    // Root + dblClick (no hold)
    await app.user.dblClick(within(pagesRegion).getByRole("button", { name: "New wiki page" }));
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/untitled?mode=edit`));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);

    // Folder + dblClick (no hold)
    await act(() => app.runtime.router.navigate({ to: WIKI as "/" }));
    const folderBtn = await within(pagesRegion).findByRole("button", { name: "Add page in Private" });
    await app.user.dblClick(folderBtn);
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/untitled-2?mode=edit`));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(2);

    // Subpage + dblClick (no hold)
    await act(() => app.runtime.router.navigate({ to: WIKI as "/" }));
    const subBtn = await within(pagesRegion).findByRole("button", { name: "Add subpage to Handbook" });
    await app.user.dblClick(subBtn);
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/untitled-3?mode=edit`));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(3);
  });

  test("navigating away while createWikiPage is pending prevents navigation hijack, and list refetch does not block navigation (S3)", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: /Handbook/ });

    // User clicks + then navigates to Files while createWikiPage is still pending.
    const heldCreate = server.hold("createWikiPage");
    await app.user.click(within(pagesRegion).getByRole("button", { name: "New wiki page" }));
    await act(() => app.runtime.router.navigate({ to: `${HOME}/files` as "/" }));
    await waitFor(() => expect(app.address()).toBe(`${HOME}/files`));
    heldCreate.release();
    await act(() => Bun.sleep(30));
    expect(server.wiki.pages.some((page) => page.slug === "untitled")).toBe(true);
    expect(app.address()).toBe(`${HOME}/files`);

    // Holding listWikiPages refetch after createWikiPage does NOT delay navigation to the new page.
    await act(() => app.runtime.router.navigate({ to: WIKI as "/" }));
    await waitFor(() => expect(app.address()).toBe(WIKI));
    const heldList = server.hold("listWikiPages");
    await app.user.click(within(pagesRegion).getByRole("button", { name: "New wiki page" }));
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/untitled-2?mode=edit`));
    heldList.release();
  });

  test("creating a subpage inherits channel access added to the parent after the sidebar list loaded (A1)", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: /Handbook/ });

    // Parent changes from workspace-wide to channel-restricted on the server after initial list load.
    const handbook = server.wiki.pages.find((page) => page.id === "pg_handbook");
    expect(handbook).toBeDefined();
    if (handbook !== undefined) handbook.access = { kind: "channel", channelId: "ch_founders" };

    await app.user.click(within(pagesRegion).getByRole("button", { name: "Add subpage to Handbook" }));
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/untitled?mode=edit`));
    const created = server.wiki.pages.find((page) => page.slug === "untitled");
    expect(created?.parentId).toBe("pg_handbook");
    expect(created?.access).toEqual({ kind: "channel", channelId: "ch_founders" });
  });

  test("virtualizes 1,000 root pages so mounted links stay bounded below 80 and quick filter still finds deep matches (S4)", async () => {
    const server = newServer();
    server.wiki.pages = Array.from({ length: 1000 }, (_, index) =>
      makePage({
        id: `pg_bulk_${String(index).padStart(4, "0")}`,
        slug: `bulk-page-${String(index).padStart(4, "0")}`,
        title: `Bulk page ${String(index).padStart(4, "0")}`,
        sortOrder: (index + 1) * 1000,
      }),
    );

    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Bulk page 0000" });
    const mounted = within(pagesRegion).getAllByRole("link");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThan(80);

    // Quick filter finds the 999th page immediately even when it was outside the virtual window.
    await app.user.type(within(slot).getByRole("searchbox", { name: "Filter pages" }), "0999");
    expect(await within(pagesRegion).findByRole("link", { name: "Bulk page 0999" })).toBeDefined();
    expect(within(pagesRegion).getAllByRole("link")).toHaveLength(1);
  });
});

describe("WikiSidebar drag and drop", () => {
  const { elementsFromPoint, getAnimations } = document;
  const origRect = HTMLElement.prototype.getBoundingClientRect;

  beforeEach(() => {
    Object.assign(document, { getAnimations: () => [] });
  });

  afterEach(() => {
    Object.assign(document, { elementsFromPoint, getAnimations });
    HTMLElement.prototype.getBoundingClientRect = origRect;
  });

  async function dragGripTo(
    grip: HTMLElement,
    targetEl: HTMLElement | (() => HTMLElement | null),
    point = { x: 40, y: 40 },
  ) {
    const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
    const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
    document.elementsFromPoint = () => {
      const el = typeof targetEl === "function" ? targetEl() : targetEl;
      return el === null ? [] : [el];
    };
    await act(async () => void fireEvent.pointerDown(grip, at(10, 10)));
    await act(async () => void fireEvent.pointerMove(document, at(point.x, point.y)));
    await act(() => Bun.sleep(20));
    await act(async () => void fireEvent.pointerUp(document, at(point.x, point.y)));
    await act(() => Bun.sleep(20));
  }

  test("nests a page under another page, blocks cyclic drops, unnests to root, and reorders siblings", async () => {
    const server = serverWithHierarchy();
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: /Handbook/ });

    // 1. Nest Policies inside Handbook (middle of target row).
    const policiesGrip = within(pagesRegion).getByRole("button", { name: "Move Policies" });
    const handbookRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_handbook"]');
    expect(handbookRow).not.toBeNull();
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === handbookRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };
    await dragGripTo(policiesGrip, handbookRow as HTMLElement, { x: 50, y: 40 });
    await waitFor(() =>
      expect(server.wiki.pages.find((page) => page.slug === "policies")?.parentId).toBe("pg_handbook"),
    );

    // 2. Cyclic drop: dragging Handbook onto its own child Onboarding is blocked with 0 move calls.
    const callsBeforeCycle = server.calls.filter((call) => call.method === "moveWikiPage").length;
    const handbookGrip = within(pagesRegion).getByRole("button", { name: "Move Handbook" });
    const onboardingRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_onboarding"]');
    expect(onboardingRow).not.toBeNull();
    await dragGripTo(handbookGrip, onboardingRow as HTMLElement, { x: 50, y: 40 });
    expect(server.calls.filter((call) => call.method === "moveWikiPage")).toHaveLength(callsBeforeCycle);

    // 3. Unnest Policies back to root via the root drop zone.
    const nestedPoliciesGrip = await within(pagesRegion).findByRole("button", { name: "Move Policies" });
    await dragGripTo(
      nestedPoliciesGrip,
      () => pagesRegion.querySelector<HTMLElement>('[data-wiki-drop="root"]'),
      { x: 50, y: 20 },
    );
    await waitFor(() =>
      expect(server.wiki.pages.find((page) => page.slug === "policies")?.parentId).toBeNull(),
    );

    // 4. Reorder Policies before Handbook (pointer in top 25% of Handbook row).
    const rootPoliciesGrip = await within(pagesRegion).findByRole("button", { name: "Move Policies" });
    const freshHandbookRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_handbook"]');
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === freshHandbookRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };
    await dragGripTo(rootPoliciesGrip, freshHandbookRow as HTMLElement, { x: 50, y: 22 });
    await waitFor(() => {
      const policiesOrder = server.wiki.pages.find((page) => page.slug === "policies")?.sortOrder;
      const handbookOrder = server.wiki.pages.find((page) => page.slug === "handbook")?.sortOrder;
      expect(typeof policiesOrder).toBe("number");
      expect((policiesOrder as number) < (handbookOrder as number)).toBe(true);
    });
    app.unmount();
  });

  test("rolls back optimistic move and shows an alert when moveWikiPage fails", async () => {
    const server = serverWithHierarchy();
    server.force("moveWikiPage", { kind: "error", status: 403, code: "wiki.page_locked" }, 5);
    const app = await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Policies" });

    const policiesGrip = within(pagesRegion).getByRole("button", { name: "Move Policies" });
    const handbookRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_handbook"]');
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === handbookRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };

    await dragGripTo(policiesGrip, handbookRow as HTMLElement, { x: 50, y: 40 });
    const alert = await within(slot).findByRole("alert");
    expect(alert.textContent).toContain("This page is locked");
    // Policies remains at root after rollback.
    expect(server.wiki.pages.find((page) => page.slug === "policies")?.parentId).toBeNull();
    await app.user.click(within(alert).getByRole("button", { name: "Dismiss error" }));
    expect(within(slot).queryByRole("alert")).toBeNull();
  });

  test("reordering a page with a hidden parent inside the same root group sends only sortOrder and preserves the hidden parent (A2)", async () => {
    const server = newServer();
    server.wiki.pages = [
      makePage({
        id: "pg_secret_parent",
        slug: "secret-parent",
        title: "Secret parent",
        access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
      }),
      makePage({
        id: "pg_alpha",
        slug: "alpha",
        title: "Alpha",
        sortOrder: 1000,
      }),
      makePage({
        id: "pg_child_of_secret",
        slug: "public-child",
        title: "Public child",
        parentId: "pg_secret_parent",
        sortOrder: 2000,
      }),
    ];

    // Iris cannot see Secret parent, so Public child is projected with parentId: null at root.
    await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Public child" });

    const childGrip = within(pagesRegion).getByRole("button", { name: "Move Public child" });
    const alphaRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_alpha"]');
    expect(alphaRow).not.toBeNull();
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === alphaRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };

    // Drop Public child before Alpha (top 25% of Alpha row).
    await dragGripTo(childGrip, alphaRow as HTMLElement, { x: 50, y: 22 });
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "moveWikiPage")).toHaveLength(1),
    );

    const moveCall = server.calls.find((call) => call.method === "moveWikiPage");
    expect(moveCall?.params.parentId).toBeUndefined();
    expect(moveCall?.params.folder).toBeUndefined();
    expect(typeof moveCall?.params.sortOrder).toBe("number");
    // The hidden parentId on the server was never cleared.
    expect(server.wiki.pages.find((page) => page.slug === "public-child")?.parentId).toBe("pg_secret_parent");
  });

  test("rejects reordering past a locked unnumbered sibling before firing any moveWikiPage call (S2/A3)", async () => {
    const server = newServer();
    server.wiki.pages = [
      makePage({ id: "pg_a", slug: "alpha", title: "Alpha", sortOrder: null }),
      makePage({ id: "pg_b", slug: "beta", title: "Beta", sortOrder: null, locked: true }),
      makePage({ id: "pg_c", slug: "gamma", title: "Gamma", sortOrder: null }),
    ];

    await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Alpha" });

    const alphaGrip = within(pagesRegion).getByRole("button", { name: "Move Alpha" });
    const betaRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_b"]');
    expect(betaRow).not.toBeNull();
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === betaRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };

    // Drop Alpha after locked Beta (bottom 25% of Beta row): needs to number Beta, so rejected upfront.
    await dragGripTo(alphaGrip, betaRow as HTMLElement, { x: 50, y: 58 });
    const alert = await within(slot).findByRole("alert");
    expect(alert.textContent).toContain("This page is locked");
    expect(server.calls.filter((call) => call.method === "moveWikiPage")).toHaveLength(0);
    expect(server.wiki.pages.find((page) => page.slug === "alpha")?.sortOrder).toBeNull();
  });

  test("reverts partial multi-page reorder and shows an alert when a sibling moveWikiPage fails with 403 (S2/A3)", async () => {
    const server = newServer();
    server.wiki.pages = [
      makePage({ id: "pg_a", slug: "alpha", title: "Alpha", sortOrder: null }),
      makePage({ id: "pg_b", slug: "beta", title: "Beta", sortOrder: null }),
      makePage({ id: "pg_c", slug: "gamma", title: "Gamma", sortOrder: null }),
    ];

    // Intercept moveWikiPage to fail with 403 ONLY for beta while alpha succeeds.
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = origFetch(jar);
      return async (url, init) => {
        if (typeof url === "string" && url.includes("/wiki/pages/beta/move")) {
          return Response.json(
            { error: { code: "wiki.page_locked", message: "This page is locked" } },
            { status: 403 },
          );
        }
        return send(url, init);
      };
    };

    await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Alpha" });

    const alphaGrip = within(pagesRegion).getByRole("button", { name: "Move Alpha" });
    const betaRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_b"]');
    expect(betaRow).not.toBeNull();
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === betaRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };

    // Drag Alpha after Beta -> writes Alpha=2000 and Beta=1000; Beta 403 triggers best-effort rollback of Alpha.
    await dragGripTo(alphaGrip, betaRow as HTMLElement, { x: 50, y: 58 });
    const alert = await within(slot).findByRole("alert");
    expect(alert.textContent).toContain("This page is locked");
    await waitFor(() =>
      expect(server.wiki.pages.find((page) => page.slug === "alpha")?.sortOrder).toBeNull(),
    );
    expect(server.wiki.pages.find((page) => page.slug === "beta")?.sortOrder).toBeNull();
    const titles = within(pagesRegion)
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(titles).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  test("keeps actively dragged row mounted in the same keyed list at full width when scrolling past the virtual window (S4)", async () => {
    const server = newServer();
    server.wiki.pages = Array.from({ length: 1000 }, (_, index) =>
      makePage({
        id: `pg_bulk_${String(index).padStart(4, "0")}`,
        slug: `bulk-page-${String(index).padStart(4, "0")}`,
        title: `Bulk page ${String(index).padStart(4, "0")}`,
        sortOrder: (index + 1) * 1000,
      }),
    );

    await renderApp({ path: WIKI, signedInAs: "usr_ana", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await within(pagesRegion).findByRole("link", { name: "Bulk page 0000" });

    const scroller = pagesRegion.closest<HTMLElement>(".frame__column");
    expect(scroller).not.toBeNull();
    const row0 = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_bulk_0000"]');
    const li0 = row0?.closest("li") ?? null;
    expect(row0).not.toBeNull();
    expect(li0).not.toBeNull();

    const grip0 = within(pagesRegion).getByRole("button", { name: "Move Bulk page 0000" });
    const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
    const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
    document.elementsFromPoint = () => [];

    // Start dragging Bulk page 0000.
    await act(async () => void fireEvent.pointerDown(grip0, at(10, 10)));
    await act(async () => void fireEvent.pointerMove(document, at(30, 30)));
    await act(() => Bun.sleep(20));

    // Scroll far past Bulk page 0000 so index 0 leaves the virtual window and index ~100 enters.
    if (scroller !== null) {
      scroller.scrollTop = 3100;
      await act(async () => void fireEvent.scroll(scroller));
      await act(() => Bun.sleep(20));
    }

    const targetRow = await waitFor(() => {
      const el = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_bulk_0100"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // The dragged row kept the exact same DOM node inside the same keyed list at full width (not vr-visually-hidden).
    const row0After = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_bulk_0000"]');
    expect(row0After).toBe(row0);
    expect(row0After?.closest("li")).toBe(li0);
    expect(li0?.className).toBe("wiki-side__item");
    expect(li0?.classList.contains("vr-visually-hidden")).toBe(false);
    expect(li0?.style.width).toBe("100%");
    expect(li0?.style.top).toBe("0px");
    expect(row0After?.textContent).toContain("Bulk page 0000");

    // Dropping on the distant visible row succeeds and nests Bulk page 0000 under Bulk page 0100.
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === targetRow) return new DOMRect(0, 20, 240, 40);
      return origRect.call(this);
    };
    document.elementsFromPoint = () => [targetRow];
    await act(async () => void fireEvent.pointerMove(document, at(50, 40)));
    await act(() => Bun.sleep(20));
    await act(async () => void fireEvent.pointerUp(document, at(50, 40)));
    await act(() => Bun.sleep(20));

    await waitFor(() =>
      expect(server.wiki.pages.find((page) => page.slug === "bulk-page-0000")?.parentId).toBe("pg_bulk_0100"),
    );
  });

  test("dropping a hidden-parent page onto another folder or the root drop zone consistently sends parentId: null (A2)", async () => {
    const server = newServer();
    server.wiki.pages = [
      makePage({
        id: "pg_hidden_parent",
        slug: "hidden-parent",
        title: "Hidden parent",
        access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
      }),
      makePage({
        id: "pg_moved",
        slug: "moved-page",
        title: "Moved page",
        folder: "Old",
        parentId: "pg_hidden_parent",
      }),
      makePage({
        id: "pg_target_in_new",
        slug: "new-anchor",
        title: "New anchor",
        folder: "New",
      }),
    ];

    const app = await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const pagesRegion = await within(await wikiSlot()).findByRole("region", { name: "Pages" });
    await app.user.click(await within(pagesRegion).findByRole("button", { name: "Expand Old" }));

    // 1. Drag from folder Old onto folder New drop zone -> sends { parentId: null, folder: "New" }.
    const movedGrip = await within(pagesRegion).findByRole("button", { name: "Move Moved page" });
    const newFolderRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-folder="New"]');
    expect(newFolderRow).not.toBeNull();
    await dragGripTo(movedGrip, newFolderRow as HTMLElement, { x: 50, y: 40 });
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "moveWikiPage")).toHaveLength(1),
    );
    expect(server.calls.filter((call) => call.method === "moveWikiPage")[0]?.params).toMatchObject({
      pageId: "moved-page",
      parentId: null,
      folder: "New",
    });

    // Re-attach hidden parent on server while page is in New, then drag to root drop zone -> sends { parentId: null, folder: "" }.
    const movedOnServer = server.wiki.pages.find((page) => page.slug === "moved-page");
    if (movedOnServer !== undefined) movedOnServer.parentId = "pg_hidden_parent";
    const movedGripInNew = await within(pagesRegion).findByRole("button", { name: "Move Moved page" });
    await dragGripTo(
      movedGripInNew,
      () => pagesRegion.querySelector<HTMLElement>('[data-wiki-drop="root"]'),
      { x: 50, y: 20 },
    );
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "moveWikiPage")).toHaveLength(2),
    );
    expect(server.calls.filter((call) => call.method === "moveWikiPage")[1]?.params).toMatchObject({
      pageId: "moved-page",
      parentId: null,
      folder: "",
    });
  });

  test("writes sibling sortOrders before moving the dragged page so a sibling error never calls moveWikiPage on a hidden-parent page (A3)", async () => {
    const server = newServer();
    server.wiki.pages = [
      makePage({
        id: "pg_hidden_parent",
        slug: "hidden-parent",
        title: "Hidden parent",
        access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
      }),
      makePage({
        id: "pg_alpha",
        slug: "alpha",
        title: "Alpha",
        folder: "Old",
        parentId: "pg_hidden_parent",
        sortOrder: null,
      }),
      makePage({
        id: "pg_beta",
        slug: "beta",
        title: "Beta",
        folder: "New",
        sortOrder: null,
      }),
      makePage({
        id: "pg_gamma",
        slug: "gamma",
        title: "Gamma",
        folder: "New",
        sortOrder: null,
      }),
    ];

    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = origFetch(jar);
      return async (url, init) => {
        if (typeof url === "string" && url.includes("/wiki/pages/beta/move")) {
          return Response.json(
            { error: { code: "wiki.page_locked", message: "This page is locked" } },
            { status: 403 },
          );
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: WIKI, signedInAs: "usr_iris", server });
    const slot = await wikiSlot();
    const pagesRegion = await within(slot).findByRole("region", { name: "Pages" });
    await app.user.click(await within(pagesRegion).findByRole("button", { name: "Expand Old" }));
    await app.user.click(await within(pagesRegion).findByRole("button", { name: "Expand New" }));

    const alphaGrip = await within(pagesRegion).findByRole("button", { name: "Move Alpha" });
    const betaRow = pagesRegion.querySelector<HTMLElement>('[data-wiki-page-id="pg_beta"]');
    expect(betaRow).not.toBeNull();
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === betaRow) return new DOMRect(0, 20, 200, 40);
      return origRect.call(this);
    };

    // Drag Alpha (in Old, with hidden parent) after Beta (in New): Beta's sortOrder write fails first.
    await dragGripTo(alphaGrip, betaRow as HTMLElement, { x: 50, y: 58 });
    const alert = await within(slot).findByRole("alert");
    expect(alert.textContent).toContain("This page is locked");

    // Alpha never received a moveWikiPage call, so its hidden parent and folder stayed untouched.
    expect(
      server.calls.filter((call) => call.method === "moveWikiPage" && call.params.pageId === "alpha"),
    ).toHaveLength(0);
    const alphaOnServer = server.wiki.pages.find((page) => page.slug === "alpha");
    expect(alphaOnServer?.parentId).toBe("pg_hidden_parent");
    expect(alphaOnServer?.folder).toBe("Old");
  });
});
