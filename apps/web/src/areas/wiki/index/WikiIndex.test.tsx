// The wiki's index as a person uses it: the pages changed lately and the tree of every page, with who
// owns each and the marks that set it apart, folders that close, the search on the server and the tag
// filter, a new page (also from a link with no page), the import of notes, the trash and the Git sync
// as sub-views with their own address, and the loading, failed and empty states.
import { describe, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/wiki";
const TITLES = ["Press checklist", "Ink suppliers", "Holidays", "Salaries", "Guillotine"];
const tree = () => screen.findByRole("navigation", { name: "Pages by folder" });
/** The pages in the tree, top to bottom, by title: a row also reads its owner and when it changed. */
const treePages = async () =>
  within(await tree())
    .queryAllByRole("link")
    .map((link) => TITLES.find((title) => link.textContent?.startsWith(title)) ?? link.textContent);
const openMenu = async (app: Awaited<ReturnType<typeof renderApp>>, item: string) => {
  await app.user.click(screen.getByRole("button", { name: "More wiki actions" }));
  await app.user.click(await screen.findByRole("menuitem", { name: item }));
};

/** A server whose wiki has `count` more pages, each changed an hour after the one before it. */
function withMorePages(count: number) {
  const server = newServer();
  const latest = Math.max(...server.wiki.pages.map((page) => Date.parse(page.versions.at(-1)?.at ?? "")));
  for (let index = 1; index <= count; index += 1) {
    const title = `Extra page ${index}`;
    server.wiki.pages.push({
      workspaceId: "workspace_birchwood",
      slug: `extra-page-${index}`,
      title,
      folder: "",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      deletedAt: null,
      deletedBy: null,
      versions: [
        {
          version: 1,
          title,
          body: "More words.",
          author: { type: "person", id: "usr_ana" },
          at: new Date(latest + index * 3_600_000).toISOString(),
          note: null,
        },
      ],
    });
  }
  return server;
}

describe("the wiki index", () => {
  test("shows every page in its folder, each with its owner and marks, and no recent group when all of them fit in it", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    expect(await treePages()).toEqual(["Press checklist", "Ink suppliers", "Holidays", "Salaries"]);
    expect(screen.queryByRole("list", { name: "Changed recently" }) === null).toBe(true);
    expect(screen.queryByText("Changed recently") === null).toBe(true);
    const pages = await tree();
    const salaries = within(pages).getByRole("link", { name: /Salaries/ });
    expect(within(salaries).getByRole("img", { name: "Restricted" })).toBeDefined();
    const holidays = within(pages).getByRole("link", { name: /Holidays/ });
    expect(within(holidays).getByRole("img", { name: "Locked" })).toBeDefined();
    expect(holidays.textContent).toContain("Jonas Lind");
    const checklist = within(pages).getByRole("link", { name: /Press checklist/ });
    expect(within(checklist).getByRole("img", { name: "Pinned" })).toBeDefined();
    expect(checklist.textContent).toContain("Scout");
    expect(screen.queryByText("4 pages") === null).toBe(true);
    expect(screen.getByRole("heading", { level: 1, name: "Wiki" })).toBeDefined();
    expect(document.title).toBe("Wiki | Birchwood Labs | Vanr");
  });

  test("a wiki larger than the recent group opens with the five pages changed last", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana", server: withMorePages(2) });
    expect((await treePages()).length).toBe(6);
    const recent = screen.getByRole("list", { name: "Changed recently" });
    const titles = within(recent)
      .getAllByRole("link")
      .map((link) => link.textContent ?? "");
    expect(titles.length).toBe(5);
    expect(titles[0]).toContain("Extra page 2");
    expect(titles[1]).toContain("Extra page 1");
    expect(titles[2]).toContain("Press checklist");
  });

  test("a folder closes and opens again", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    await app.user.click(within(await tree()).getByRole("button", { name: /Print/ }));
    expect(await treePages()).toEqual(["Holidays", "Salaries"]);
    await app.user.click(within(await tree()).getByRole("button", { name: /Print/ }));
    expect(await treePages()).toEqual(["Press checklist", "Ink suppliers", "Holidays", "Salaries"]);
  });

  test("searches on the server, filters by tag, and says when nothing matches", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    await app.user.click(screen.getByRole("button", { name: "All tags" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "#daily" }));
    expect(await treePages()).toEqual(["Press checklist"]);
    expect(screen.queryByRole("list", { name: "Changed recently" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "#daily" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "All tags" }));
    await app.user.type(screen.getByRole("searchbox", { name: "Search pages" }), "porto");
    await waitFor(async () => expect(await treePages()).toEqual(["Ink suppliers"]));
    expect(
      app.server.calls.some((call) => call.method === "getWikiSearch" && call.params.q === "porto"),
    ).toBe(true);
    await app.user.type(screen.getByRole("searchbox", { name: "Search pages" }), "zzz");
    expect(await screen.findByText("No page matches.")).toBeDefined();
  });

  test("a failed search says so and tries again", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    app.server.force("getWikiSearch", { kind: "error", status: 500, code: "internal" }, 50);
    await app.user.type(screen.getByRole("searchbox", { name: "Search pages" }), "ink");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("The search did not go through")).toBeDefined();
    app.server.unforce("getWikiSearch");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect(await treePages()).toEqual(["Press checklist", "Ink suppliers"]));
  });

  test("a link with no page creates it immediately with its folder and title, opening in edit mode with title focused", async () => {
    const app = await renderApp({ path: `${PATH}?new=Guides%2FOnboarding`, signedInAs: "usr_ana" });
    await waitFor(() => expect(app.address()).toBe(`${PATH}/onboarding?mode=edit`));
    expect(screen.queryByRole("dialog")).toBeNull();
    const field = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(field.value).toBe("Onboarding");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(app.server.wiki.pages.find((page) => page.slug === "onboarding")?.folder).toBe("Guides");
  });

  test("New page creates an untitled page immediately in edit mode without a dialog and guards double-clicks", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    const held = app.server.hold("createWikiPage");
    const button = screen.getByRole("button", { name: "New page" });
    await app.user.click(button);
    await app.user.click(button);
    expect(app.server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
    held.release();
    await waitFor(() => expect(app.address()).toBe(`${PATH}/untitled?mode=edit`));
    expect(screen.queryByRole("dialog")).toBeNull();
    const field = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(field.value).toBe("Untitled");
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  test("a creation error from ?new= shows an alert and retries cleanly", async () => {
    const server = newServer();
    server.force("createWikiPage", { kind: "error", status: 500, code: "internal" }, 1);
    const app = await renderApp({ path: `${PATH}?new=Guides%2FRetry%20me`, signedInAs: "usr_ana", server });
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("The page could not be created")).toBeDefined();
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}/retry-me?mode=edit`));
    expect(app.server.wiki.pages.find((page) => page.slug === "retry-me")?.folder).toBe("Guides");
  });

  test("?new= strips .md before creating and opens the same page in read mode on a second click", async () => {
    const server = newServer();
    const first = await renderApp({
      path: `${PATH}?new=Guides%2FOnboarding.md`,
      signedInAs: "usr_ana",
      server,
    });
    await waitFor(() => expect(first.address()).toBe(`${PATH}/onboarding?mode=edit`));
    const created = server.wiki.pages.find((page) => page.slug === "onboarding");
    expect(created?.title).toBe("Onboarding");
    expect(created?.folder).toBe("Guides");
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
    first.unmount();

    const second = await renderApp({
      path: `${PATH}?new=Guides%2FOnboarding.md`,
      signedInAs: "usr_ana",
      server,
    });
    await waitFor(() => expect(second.address()).toBe(`${PATH}/onboarding`));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
  });

  test("?new= waits for listWikiPages, opens existing pages in read mode, and retries without creating when list fails", async () => {
    const server = newServer();
    const held = server.hold("listWikiPages");
    const existing = await renderApp({
      path: `${PATH}?new=Press%20checklist`,
      signedInAs: "usr_ana",
      server,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(server.calls.some((call) => call.method === "createWikiPage")).toBe(false);
    held.release();
    await waitFor(() => expect(existing.address()).toBe(`${PATH}/press-checklist`));
    expect(server.calls.some((call) => call.method === "createWikiPage")).toBe(false);
    existing.unmount();

    const failing = newServer();
    failing.force("listWikiPages", { kind: "error", status: 500, code: "internal" }, 5);
    const app = await renderApp({
      path: `${PATH}?new=Guides%2FAfter%20retry`,
      signedInAs: "usr_ana",
      server: failing,
    });
    expect(await screen.findByText("The wiki could not be loaded")).toBeDefined();
    expect(failing.calls.some((call) => call.method === "createWikiPage")).toBe(false);
    failing.unforce("listWikiPages");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}/after-retry?mode=edit`));
    expect(failing.wiki.pages.find((page) => page.slug === "after-retry")?.folder).toBe("Guides");
  });

  test("Back and Forward while ?new= creation is in flight never sends a second POST", async () => {
    const server = newServer();
    const held = server.hold("createWikiPage");
    const first = await renderApp({
      path: `${PATH}?new=Guides%2FDedup`,
      signedInAs: "usr_ana",
      server,
    });
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1),
    );
    await waitFor(() => expect(first.address()).toBe(PATH));
    first.unmount();

    const second = await renderApp({
      path: `${PATH}?new=Guides%2FDedup`,
      signedInAs: "usr_ana",
      server,
    });
    await waitFor(() => expect(second.address()).toBe(PATH));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
    held.release();
    await waitFor(() => expect(second.address()).toBe(`${PATH}/dedup?mode=edit`));
    expect(server.calls.filter((call) => call.method === "createWikiPage")).toHaveLength(1);
  });

  test("the import is in the more menu, and asks for the files", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    const picker = screen.getByTestId("wiki-import") as HTMLInputElement;
    let asked = false;
    picker.addEventListener("click", () => {
      asked = true;
    });
    await openMenu(app, "Import notes…");
    await waitFor(() => expect(asked).toBe(true));
  });

  test("a vault is imported on its own: a zip picked with other files is refused", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    fireEvent.change(screen.getByTestId("wiki-import"), {
      target: {
        files: [
          new File(["zip"], "vault.zip", { type: "application/zip" }),
          new File(["note"], "note.md", { type: "text/markdown" }),
        ],
      },
    });
    expect(
      await screen.findByText("Import a vault on its own: pick one .zip and nothing else."),
    ).toBeDefined();
  });

  test("imports Markdown notes and says how many came in; anything else alone is refused", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    const picker = screen.getByTestId("wiki-import");
    // The picker suggests Markdown and zips, but a person can still pick anything.
    fireEvent.change(picker, {
      target: { files: [new File(["just a picture"], "photo.png", { type: "image/png" })] },
    });
    expect(await screen.findByText("Pick Markdown notes (.md) or a vault in a .zip.")).toBeDefined();
    fireEvent.change(picker, {
      target: {
        files: [
          new File(["Cut on the left."], "Guillotine.md", { type: "text/markdown" }),
          new File(["x"], "photo.png", { type: "image/png" }),
        ],
      },
    });
    expect(await screen.findByText("Imported 1 pages, skipped 1.")).toBeDefined();
    await waitFor(async () => expect(await treePages()).toContain("Guillotine"));
  });

  test("a vault over 50 MB is refused before it is sent", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    const zip = new File(["zip"], "vault.zip", { type: "application/zip" });
    Object.defineProperty(zip, "size", { value: 50 * 1024 * 1024 + 1 });
    fireEvent.change(screen.getByTestId("wiki-import"), { target: { files: [zip] } });
    expect(
      await screen.findByText("This vault is larger than 50 MB. Split it into smaller zips."),
    ).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "importWikiVault")).toBe(false);
  });

  test("the trash opens at its own address, and the way back leads to the index", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    await openMenu(app, "Trash");
    await waitFor(() => expect(app.address()).toBe(`${PATH}?view=trash`));
    const list = await screen.findByRole("list", { name: "Wiki trash" });
    expect(within(list).getByText("Old price list")).toBeDefined();
    expect(document.title).toBe("Wiki trash | Birchwood Labs | Vanr");
    expect(screen.getByRole("heading", { level: 1, name: "Wiki trash" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Wiki" }));
    await waitFor(() => expect(app.address()).toBe(PATH));
    expect(await tree()).toBeDefined();
  });

  test("the trash: restore opens the page", async () => {
    const app = await renderApp({ path: `${PATH}?view=trash`, signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: "Wiki trash" });
    await app.user.click(within(list).getByRole("button", { name: "Restore Old price list" }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}/old-price-list`));
  });

  test("delete for good, then the trash is empty", async () => {
    const app = await renderApp({ path: `${PATH}?view=trash`, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "Delete Old price list for good" }));
    expect(await screen.findByText("The trash is empty")).toBeDefined();
  });

  test("someone who did not make a trashed page is told who can restore it", async () => {
    await renderApp({ path: `${PATH}?view=trash`, signedInAs: "usr_iris" });
    expect(await screen.findByText("Its author or an admin can restore it.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Restore Old price list" }) === null).toBe(true);
  });

  test("the Git sync opens over the index at its own address: a repository, its settings as rows, a sync, and the switch removes it", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    await openMenu(app, "Git sync…");
    await waitFor(() => expect(app.address()).toBe(`${PATH}?view=git`));
    const dialog = await screen.findByRole("dialog", { name: "Wiki Git sync" });
    expect(within(dialog).getByText("Not connected")).toBeDefined();
    expect(within(dialog).queryByRole("switch", { name: "Connected" }) === null).toBe(true);
    await app.user.type(within(dialog).getByLabelText("Repository URL"), "https://git.example/wiki.git");
    await app.user.type(within(dialog).getByLabelText("Access token"), "secret-token-1234");
    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    expect(await within(dialog).findByText("https://git.example/wiki.git")).toBeDefined();
    expect(within(dialog).getByText("Branch main")).toBeDefined();
    expect(within(dialog).getByText("Saved, ending in …1234")).toBeDefined();
    expect(within(dialog).getByText("Never")).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Sync now" }));
    expect(await within(dialog).findByText("3 pushed")).toBeDefined();
    expect(within(dialog).getByText("1 restricted skipped")).toBeDefined();
    await app.user.click(within(dialog).getByRole("switch", { name: "Connected" }));
    await waitFor(() => expect(app.server.wiki.gitConfigs.size).toBe(0));
    expect(await within(dialog).findByText("Not connected")).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(app.address()).toBe(PATH));
    // The open dialog hides the index from assistive tech; once it closes, the index's heading is back.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Wiki Git sync" }) === null).toBe(true));
    expect(screen.getByRole("heading", { level: 1, name: "Wiki" })).toBeDefined();
  });

  test("only an admin is offered the Git sync, even at its address", async () => {
    const app = await renderApp({ path: `${PATH}?view=git`, signedInAs: "usr_iris" });
    expect(await tree()).toBeDefined();
    expect(screen.queryByRole("dialog", { name: "Wiki Git sync" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "More wiki actions" }));
    expect(await screen.findByRole("menuitem", { name: "Trash" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Git sync…" }) === null).toBe(true);
  });

  test("a restricted page is not there for someone who does not read it: not in the tree, the search or its address", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris" });
    expect(await treePages()).toEqual(["Press checklist", "Ink suppliers", "Holidays"]);
    await app.user.type(screen.getByRole("searchbox", { name: "Search pages" }), "founders");
    expect(await screen.findByText("No page matches.")).toBeDefined();
    app.unmount();
    await renderApp({ path: `${PATH}/salaries`, signedInAs: "usr_iris" });
    expect(await screen.findByText("No page here")).toBeDefined();
    expect(screen.queryByText("Only for the founders.") === null).toBe(true);
  });

  test("a link path as long as the server allows (200-character folder and title) creates the page immediately", async () => {
    const folder = "f".repeat(200);
    const name = "t".repeat(200);
    const app = await renderApp({
      path: `${PATH}?new=${encodeURIComponent(`${folder}/${name}`)}`,
      signedInAs: "usr_ana",
    });
    const field = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(field.value).toBe(name);
    expect(app.server.wiki.pages.find((page) => page.title === name)?.folder).toBe(folder);
  });

  test("a new search says it is on its way while the last results stay", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await tree();
    const search = screen.getByRole("searchbox", { name: "Search pages" });
    fireEvent.change(search, { target: { value: "porto" } });
    await waitFor(async () => expect(await treePages()).toEqual(["Ink suppliers"]));
    const held = app.server.hold("getWikiSearch");
    fireEvent.change(search, { target: { value: "press" } });
    expect(await screen.findByText("Searching…")).toBeDefined();
    expect(await treePages()).toEqual(["Ink suppliers"]);
    held.release();
  });

  test("a wiki error reads in the interface language, not the server's English", async () => {
    const server = newServer();
    server.force(
      "getWikiSearch",
      {
        kind: "error",
        status: 400,
        code: "wiki.invalid_text",
        message: "Text can't contain a NUL character",
      },
      50,
    );
    await renderApp({ path: PATH, signedInAs: "usr_ana", server, languages: ["pt-BR"] });
    fireEvent.change(await screen.findByRole("searchbox", { name: "Buscar páginas" }), {
      target: { value: "press" },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("O texto tem um caractere que não pode ser salvo.");
    expect(alert.textContent).not.toContain("NUL");
  });

  test("loading, failed with a retry that works, and empty", async () => {
    const server = newServer();
    const held = server.hold("listWikiPages");
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    expect(await screen.findByRole("status")).toBeDefined();
    server.force("listWikiPages", { kind: "error", status: 500, code: "internal" }, 4);
    held.release();
    expect(await screen.findByText("The wiki could not be loaded")).toBeDefined();
    server.unforce("listWikiPages");
    server.wiki.pages = [];
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No pages yet")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Wiki" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Write the first page" })).toBeDefined();
  });

  test("virtualizes folders and pages when the scroller has height, falls back to all rows when height is 0, and shares one timer", async () => {
    const buildServer = () => {
      const server = newServer();
      const latest = Math.max(...server.wiki.pages.map((page) => Date.parse(page.versions.at(-1)?.at ?? "")));
      for (let i = 1; i <= 80; i += 1) {
        const folder = i <= 40 ? "Alpha" : "Beta";
        const title = `Bulk page ${String(i).padStart(2, "0")}`;
        server.wiki.pages.push({
          workspaceId: "workspace_birchwood",
          slug: `bulk-page-${i}`,
          title,
          folder,
          tags: [],
          altTitles: [],
          props: {},
          pinned: false,
          locked: false,
          deletedAt: null,
          deletedBy: null,
          versions: [
            {
              version: 1,
              title,
              body: "Text.",
              author: { type: "person", id: "usr_ana" },
              at: new Date(latest + i * 60_000).toISOString(),
              note: null,
            },
          ],
        });
      }
      return server;
    };

    // clientHeight === 0 (default Happy DOM): every page and folder mounts unchanged, sharing one clock timer.
    const unvirtualized = await renderApp({ path: PATH, signedInAs: "usr_ana", server: buildServer() });
    const fullNav = await tree();
    expect(within(fullNav).getAllByRole("link")).toHaveLength(84);
    expect(within(fullNav).getAllByRole("button")).toHaveLength(3); // Alpha, Beta, Print
    expect(unvirtualized.clock.pending().filter((ms) => ms === 60_000)).toHaveLength(1);
    unvirtualized.unmount();

    // Measurable scroller height: mounts only a bounded slice and updates cleanly when collapsing a folder.
    const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.id === "content" ? 400 : 0;
      },
    });
    try {
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server: buildServer() });
      const nav = await tree();
      const mountedLinks = within(nav).getAllByRole("link");
      expect(mountedLinks.length).toBeGreaterThan(0);
      expect(mountedLinks.length).toBeLessThan(40);
      expect(within(nav).getByRole("button", { name: /Alpha/ })).toBeDefined();
      expect(app.clock.pending().filter((ms) => ms === 60_000)).toHaveLength(1);

      // Collapsing Alpha removes its 40 child pages and immediately reveals Beta in the visible window.
      await app.user.click(within(nav).getByRole("button", { name: /Alpha/ }));
      expect(within(nav).getByRole("button", { name: /Beta/ })).toBeDefined();
      expect(within(nav).queryByRole("link", { name: /Bulk page 01/ })).toBeNull();
      expect(within(nav).getByRole("link", { name: /Bulk page 41/ })).toBeDefined();
    } finally {
      if (origDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", origDesc);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });
});
