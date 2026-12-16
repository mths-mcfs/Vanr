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
});
