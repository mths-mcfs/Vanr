// A wiki page as a person uses it, without the live document (the fake server has none, so the page
// shows its published text): reading and editing, the bar and the page's drawer, renaming in place,
// properties, the version history and a restore, pin, lock and the trash by who may, and the missing
// and failed states.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import * as Y from "yjs";
import { newServer, renderApp, TEST_NOW } from "../../../../test/app.tsx";
import { FakeCollabSocket, seedBlocks } from "../../../../test/live-socket.ts";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;
/** The page being edited, and the drawer's views by their address. */
const EDIT = `${PAGE}?mode=edit`;
const PROPS = `${PAGE}?about=properties`;
const LINKS = `${PAGE}?about=links`;
const title = () => screen.findByRole("textbox", { name: "Page title" });
const heading = (name = "Press checklist") => screen.findByRole("heading", { level: 1, name });
const tagsField = () => screen.findByRole("textbox", { name: "Add to Tags" });
const actions = async (app: Awaited<ReturnType<typeof renderApp>>) => {
  await app.user.click(await screen.findByRole("button", { name: "Page actions" }));
  return screen.findByRole("menu");
};

describe("a wiki page", () => {
  test("reads first: where it is, its text read only, Edit as the one action, and its facts in the drawer", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    expect(await heading()).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Page title" }) === null).toBe(true);
    const crumbs = screen.getByRole("navigation", { name: "Where the page is" });
    expect(within(crumbs).getByRole("link", { name: "Wiki" })).toBeDefined();
    expect(crumbs.textContent).toContain("Print");
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    const text = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(text.textContent).toContain("Clean the rollers and check the"));
    expect(text.getAttribute("contenteditable")).toBe("false");
    expect(document.title).toBe("Press checklist | Birchwood Labs | Vanr");

    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "About this page" }));
    await waitFor(() => expect(app.address()).toBe(`${PAGE}?about=page`));
    const about = await screen.findByRole("dialog", { name: "About this page" });
    expect(within(about).getByText("Scout, yesterday")).toBeDefined();
    expect(within(about).getByText("Version 2")).toBeDefined();
    expect(within(about).getByText("12 times")).toBeDefined();
    await app.user.click(within(about).getByRole("button", { name: /^Links/ }));
    await waitFor(() => expect(app.address()).toBe(LINKS));
    const links = await screen.findByRole("dialog", { name: "Links" });
    const outline = await within(links).findByRole("navigation", { name: "On this page" });
    expect(within(outline).getByRole("button", { name: "After" })).toBeDefined();
    expect(within(links).getByRole("link", { name: "Ink suppliers" })).toBeDefined();
    await app.user.click(within(links).getByRole("button", { name: "Back to About this page" }));
    expect(await screen.findByRole("dialog", { name: "About this page" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(app.address()).toBe(PAGE));
  });

  test("Edit makes the title a field and Exit editing goes back to reading", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    await app.user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(app.address()).toBe(EDIT));
    expect(((await title()) as HTMLInputElement).value).toBe("Press checklist");
    await app.user.click(screen.getByRole("button", { name: "Exit editing" }));
    await waitFor(() => expect(app.address()).toBe(PAGE));
    expect(await heading()).toBeDefined();
  });

  test("renames in place: Enter saves and Escape goes back", async () => {
    const app = await renderApp({ path: EDIT, signedInAs: "usr_ana" });
    const field = await title();
    await app.user.clear(field);
    await app.user.type(field, "Press list{Escape}");
    expect((field as HTMLInputElement).value).toBe("Press checklist");
    await app.user.clear(field);
    await app.user.type(field, "Morning press checklist");
    field.blur();
    await waitFor(() =>
      expect(
        app.server.calls.some(
          (call) => call.method === "renameWikiPage" && call.params.title === "Morning press checklist",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(app.server.wiki.pages[0]?.versions.at(-1)?.version).toBe(3));
    // The editor's name follows the new title.
    expect(await screen.findByRole("textbox", { name: "Text of Morning press checklist" })).toBeDefined();
  });

  test("a tag added on the page is saved, once more on the fresh version when someone saved in between", async () => {
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    // Jonas saved a tag of his own meanwhile: the retry adds "ink" to his list, never drops his tag.
    const page = app.server.wiki.pages[0];
    if (page !== undefined) {
      page.tags = [...page.tags, "safety"];
      const last = page.versions.at(-1);
      if (last !== undefined) page.versions.push({ ...last, version: last.version + 1, note: "meta" });
    }
    app.server.force("updateWikiPageMeta", { kind: "error", status: 409, code: "wiki.stale_draft" }, 1);
    await app.user.type(screen.getByRole("textbox", { name: "Add to Tags" }), "ink{Enter}");
    await waitFor(() => expect(app.server.wiki.pages[0]?.tags).toEqual(["print", "daily", "safety", "ink"]));
    expect(app.server.calls.filter((call) => call.method === "updateWikiPageMeta")).toHaveLength(2);
  });

  test("two tags added one after the other both stay, the second waiting for the first to save", async () => {
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    const held = app.server.hold("updateWikiPageMeta");
    const field = screen.getByRole("textbox", { name: "Add to Tags" });
    await app.user.type(field, "ink{Enter}");
    await app.user.type(field, "safety{Enter}");
    held.release();
    await waitFor(() => expect(app.server.wiki.pages[0]?.tags).toEqual(["print", "daily", "ink", "safety"]));
  });

  test("the history compares versions and restores an older one as a new version", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Version history" }));
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    const versions = within(dialog).getByRole("list", { name: "Versions" });
    expect(within(versions).getAllByRole("button")).toHaveLength(2);
    expect(await within(dialog).findByText(/Version 1 → 2: 3 added, 1 removed/)).toBeDefined();
    await app.user.click(within(versions).getByRole("button", { name: /Version 1/ }));
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByText("Version 1 is back as version 3.")).toBeDefined();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "History of Press checklist" }) === null).toBe(true),
    );
  });

  test("pin and lock from the menu; only an admin is offered the lock", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.pinned).toBe(false));
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Lock" }));
    expect(await screen.findByText("Locked")).toBeDefined();
    app.unmount();

    const member = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_iris" });
    await heading("Ink suppliers");
    const menu = await actions(member);
    expect(within(menu).getByRole("menuitem", { name: "Pin" })).toBeDefined();
    expect(within(menu).queryByRole("menuitem", { name: "Lock" }) === null).toBe(true);
    expect(within(menu).queryByRole("menuitem", { name: "Move to trash" }) === null).toBe(true);
  });

  test("pinning the page keeps the editor that is open: the same document, not a new one", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    const text = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.pinned).toBe(false));
    await within(await actions(app)).findByRole("menuitem", { name: "Pin" });
    await app.user.keyboard("{Escape}");
    expect(text.isConnected).toBe(true);
    expect(screen.getByRole("textbox", { name: "Text of Press checklist" }) === text).toBe(true);
  });

  test("a new option of a select property is saved on its definition, then picked", async () => {
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    await app.user.click(screen.getByRole("button", { name: "Add a property" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Stage" }));
    await app.user.type(
      await screen.findByRole("textbox", { name: "New option for Stage" }),
      "Review{Enter}",
    );
    await waitFor(() =>
      expect(app.server.wiki.defs.get("workspace_birchwood")?.defs[1]?.options?.map((o) => o.name)).toEqual([
        "Draft",
        "Live",
        "Review",
      ]),
    );
    const review = app.server.wiki.defs.get("workspace_birchwood")?.defs[1]?.options?.[2]?.id;
    await waitFor(() => expect(app.server.wiki.pages[0]?.props.prop_stage).toBe(review));
  });

  test("a select property made on the page starts empty and takes its first option there", async () => {
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    await app.user.click(screen.getByRole("button", { name: "Add a property" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "New property…" }));
    await app.user.type(screen.getByRole("textbox", { name: "Property name" }), "Topic");
    await app.user.click(screen.getByRole("combobox", { name: "Property type" }));
    await app.user.click(await screen.findByRole("option", { name: "Select" }));
    await app.user.click(screen.getByRole("button", { name: "Add" }));
    await app.user.type(await screen.findByRole("textbox", { name: "New option for Topic" }), "Inks{Enter}");
    const defs = () => app.server.wiki.defs.get("workspace_birchwood")?.defs ?? [];
    await waitFor(() =>
      expect(
        defs()
          .find((def) => def.name === "Topic")
          ?.options?.map((o) => o.name),
      ).toEqual(["Inks"]),
    );
    const topic = defs().find((def) => def.name === "Topic");
    await waitFor(() =>
      expect(app.server.wiki.pages[0]?.props[topic?.id ?? ""]).toBe(topic?.options?.[0]?.id),
    );
  });

  test("the links view says when its links failed, and tries again", async () => {
    const server = newServer();
    server.force("getWikiPagePanel", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: LINKS, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The links could not be loaded")).toBeDefined();
    server.unforce("getWikiPagePanel");
    const side = screen.getByRole("dialog", { name: "Links" });
    await app.user.click(within(side).getByRole("button", { name: "Retry" }));
    expect(await within(side).findByRole("link", { name: "Ink suppliers" })).toBeDefined();
  });

  test("a locked page reads only for a member: its title is not a field", async () => {
    await renderApp({ path: `${WIKI}/holidays`, signedInAs: "usr_iris" });
    expect(await screen.findByRole("heading", { level: 1, name: "Holidays" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Page title" }) === null).toBe(true);
  });

  test("moving to the trash asks first, then goes back to the index without the page", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Move to trash" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Move Press checklist to the trash?" });
    await app.user.click(within(confirm).getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(app.address()).toBe(WIKI));
    const tree = await screen.findByRole("navigation", { name: "Pages by folder" });
    await waitFor(() =>
      expect(within(tree).queryByRole("link", { name: /Press checklist/ }) === null).toBe(true),
    );
  });

  test("an embedded image whose attachment loads after the editor turns from a link into the image", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist !== undefined) {
      const last = checklist.versions.at(-1);
      if (last !== undefined) last.body = "![[img.png]]";
    }
    const original = server.fetch.bind(server);
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    server.fetch = (jar) => {
      const fetch = original(jar);
      return async (url, options) => {
        const path = new URL(String(url), "https://vanr.test").pathname;
        if (path.endsWith("/wiki/attachments")) {
          await held;
          return Response.json({
            attachments: [{ path: "img.png", fileId: "file_img", contentType: "image/png" }],
          });
        }
        if (path.endsWith("/files/file_img/blob"))
          return new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/png" } });
        return fetch(url, options);
      };
    };
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    const link = await within(editor).findByRole("link", { name: "img.png" });
    expect(link.getAttribute("data-missing")).toBe("true");
    await act(async () => release());
    expect(await within(editor).findByRole("img", { name: "img.png" })).toBeDefined();
    expect(within(editor).queryByRole("link", { name: "img.png" }) === null).toBe(true);
  });

  test("Escape throws away a tag being typed: leaving the field after it saves nothing", async () => {
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    const tags = (await screen.findByRole("textbox", { name: "Add to Tags" })) as HTMLInputElement;
    await app.user.type(tags, "do-not-save{Escape}{Tab}");
    expect(tags.value).toBe("");
    expect(screen.getByRole("dialog", { name: "Properties" })).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "updateWikiPageMeta")).toBe(false);
  });

  test("the about panel renders inline inside the page layout and closes on Escape outside fields", async () => {
    const app = await renderApp({ path: `${PAGE}?about=page`, signedInAs: "usr_ana" });
    const panel = await screen.findByRole("dialog", { name: "About this page" });
    expect(panel.closest(".wiki-page")).not.toBeNull();
    expect(panel.contains(document.activeElement)).toBe(true);
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(app.address()).toBe(PAGE));
    expect(screen.queryByRole("dialog", { name: "About this page" }) === null).toBe(true);
  });

  test("opening the about panel moves focus inside and closing returns focus to the trigger", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    const trigger = screen.getByRole("button", { name: "Page actions" });
    await app.user.click(trigger);
    await app.user.click(await screen.findByRole("menuitem", { name: "About this page" }));
    const panel = await screen.findByRole("dialog", { name: "About this page" });
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "About this page" }) === null).toBe(true),
    );
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  });

  test("switching views from external triggers while the panel is already open moves focus into the panel and returns focus to the latest trigger", async () => {
    const app = await renderApp({ path: `${PAGE}?about=page`, signedInAs: "usr_ana" });
    await screen.findByRole("dialog", { name: "About this page" });
    const trigger = screen.getByRole("button", { name: "Page actions" });
    await app.user.click(trigger);
    await app.user.click(await screen.findByRole("menuitem", { name: "Version history" }));
    const history = await screen.findByRole("dialog", { name: "History of Press checklist" });
    await waitFor(() => expect(history.contains(document.activeElement)).toBe(true));
    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "History of Press checklist" }) === null).toBe(true),
    );
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
    app.unmount();

    const second = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana" });
    await screen.findByRole("dialog", { name: "History of Press checklist" });
    const proposals = await screen.findByRole("button", { name: "1 proposal to review" });
    proposals.focus();
    await second.user.keyboard("{Enter}");
    const notes = await screen.findByRole("dialog", { name: "Comments and proposals" });
    await waitFor(() => expect(notes.contains(document.activeElement)).toBe(true));
    await second.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Comments and proposals" }) === null).toBe(true),
    );
    await waitFor(() => expect(document.activeElement === proposals).toBe(true));
  });

  test("below 40rem the overlay panel marks the main pane inert until closed", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 39.999rem)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const app = await renderApp({ path: `${PAGE}?about=page`, signedInAs: "usr_ana" });
      await screen.findByRole("dialog", { name: "About this page" });
      await waitFor(() =>
        expect(document.querySelector(".wiki-page__main")?.hasAttribute("inert")).toBe(true),
      );
      await app.user.keyboard("{Escape}");
      await waitFor(() =>
        expect(document.querySelector(".wiki-page__main")?.hasAttribute("inert")).toBe(false),
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  test("a page linked twice shows once among the links out", async () => {
    const server = newServer();
    const last = server.wiki.pages[0]?.versions.at(-1);
    if (last !== undefined) last.body = "[[Ink suppliers]] and again [[Ink suppliers]]";
    await renderApp({ path: LINKS, signedInAs: "usr_ana", server });
    const side = await screen.findByRole("dialog", { name: "Links" });
    const out = await within(side).findByRole("region", { name: "1 link out" });
    expect(within(out).getAllByRole("link", { name: "Ink suppliers" })).toHaveLength(1);
  });

  test("the history shows the first version's whole text, not an empty comparison", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Version history" }));
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    expect(await within(dialog).findByText("The first version, as it was written:")).toBeDefined();
    expect(within(dialog).getByText(/Clean the rollers\./)).toBeDefined();
    expect(within(dialog).queryByText(/same version/) === null).toBe(true);
  });

  test("the first version that fails to load says so and tries again", async () => {
    const server = newServer();
    server.force("getWikiPageVersion", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    await heading();
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Version history" }));
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const alert = await within(dialog).findByRole("alert");
    expect(within(alert).getByText("The comparison could not be loaded")).toBeDefined();
    expect(within(dialog).queryByText(/same version/) === null).toBe(true);
    server.unforce("getWikiPageVersion");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByText("The first version, as it was written:")).toBeDefined();
  });

  test("a page an agent wrote first is not trashed by who it wrote it for, as the server refuses", async () => {
    const server = newServer();
    const ink = server.wiki.pages.find((each) => each.slug === "ink-suppliers");
    const first = ink?.versions[0];
    if (first !== undefined)
      first.author = { type: "agent", id: "agt_scout", actingFor: "usr_iris" } as typeof first.author;
    const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_iris", server });
    await heading("Ink suppliers");
    expect(within(await actions(app)).queryByRole("menuitem", { name: "Move to trash" }) === null).toBe(true);
  });

  test("a link to a heading of the same page scrolls there, and one to another page's heading opens it there", async () => {
    const server = newServer();
    const ink = server.wiki.pages.find((each) => each.slug === "ink-suppliers");
    const last = ink?.versions.at(-1);
    if (last !== undefined)
      last.body = "Two suppliers.\n\n## Prices\n\nSee [[#Prices]] and [[Press checklist#After]].";
    const scrolled: string[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    };
    try {
      const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_ana", server });
      const editor = await screen.findByRole("textbox", { name: "Text of Ink suppliers" });
      await app.user.click(await within(editor).findByRole("link", { name: "Prices" }));
      expect(scrolled).toEqual(["Prices"]);
      expect(app.address()).toBe(`${WIKI}/ink-suppliers`);
      await app.user.click(within(editor).getByRole("link", { name: "Press checklist › After" }));
      await waitFor(() => expect(app.address()).toBe(`${WIKI}/press-checklist?at=After`));
      await waitFor(() => expect(scrolled).toEqual(["Prices", "After"]));
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  test("the outline scrolls to a heading by its name in the open document", async () => {
    const scrolled: string[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    };
    try {
      const app = await renderApp({ path: LINKS, signedInAs: "usr_ana" });
      await screen.findByRole("textbox", { name: "Text of Press checklist" });
      const outline = await screen.findByRole("navigation", { name: "On this page" });
      await app.user.click(within(outline).getByRole("button", { name: "After" }));
      expect(scrolled).toEqual(["After"]);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  test("the outline's second heading of the same name scrolls to the second one", async () => {
    const server = newServer();
    const last = server.wiki.pages[0]?.versions.at(-1);
    // "notes" in another case is the same heading to the editor: the count matches it the same way.
    if (last !== undefined) last.body = "## Notes\n\nFirst.\n\n## notes\n\nSecond.";
    const hit: number[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      hit.push([...document.querySelectorAll(".wiki-prose h2")].indexOf(this));
    };
    try {
      const app = await renderApp({ path: LINKS, server, signedInAs: "usr_ana" });
      await screen.findByRole("textbox", { name: "Text of Press checklist" });
      const outline = await screen.findByRole("navigation", { name: "On this page" });
      await waitFor(() =>
        expect(within(outline).getAllByRole("button", { name: /^notes$/i })).toHaveLength(2),
      );
      await app.user.click(within(outline).getAllByRole("button", { name: /^notes$/i })[1] as HTMLElement);
      expect(hit).toEqual([1]);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  test("the Enter that ends an input method's composition saves no tag and no property", async () => {
    const metaCalls = (app: Awaited<ReturnType<typeof renderApp>>) =>
      app.server.calls.filter((call) => call.method === "updateWikiPageMeta").length;
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    const tags = screen.getByRole("textbox", { name: "Add to Tags" });
    await app.user.type(tags, "インク");
    fireEvent.keyDown(tags, { key: "Enter", isComposing: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(metaCalls(app)).toBe(0);
    expect((tags as HTMLInputElement).value).toBe("インク");
    app.unmount();

    const again = await renderApp({ path: PROPS, signedInAs: "usr_ana" });
    await tagsField();
    const owner = screen.getByRole("textbox", { name: "Owner" });
    await again.user.type(owner, "!");
    fireEvent.keyDown(owner, { key: "Enter", isComposing: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(metaCalls(again)).toBe(0);
  });

  test("changing the day of a date keeps the rest of the stored value, such as its end", async () => {
    const server = newServer();
    const defs = server.wiki.defs.get("workspace_birchwood");
    defs?.defs.push({ id: "prop_due", name: "Due", type: "date" });
    const checklist = server.wiki.pages[0];
    if (checklist !== undefined) checklist.props.prop_due = { start: "2026-11-20", end: "2026-11-25" };
    const app = await renderApp({ path: PROPS, signedInAs: "usr_ana", server });
    await tagsField();
    const due = (await screen.findByLabelText("Due")) as HTMLInputElement;
    fireEvent.change(due, { target: { value: "2026-11-21" } });
    fireEvent.keyDown(due, { key: "Enter" });
    await waitFor(() =>
      expect(app.server.wiki.pages[0]?.props.prop_due).toEqual({ start: "2026-11-21", end: "2026-11-25" }),
    );
  });

  test("a page that is not there offers to create it immediately in edit mode", async () => {
    const app = await renderApp({ path: `${WIKI}/packing-guide`, signedInAs: "usr_ana" });
    expect(await screen.findByText("No page here")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Create this page" }));
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/packing-guide?mode=edit`));
    const field = (await title()) as HTMLInputElement;
    expect(field.value).toBe("packing-guide");
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  test("breadcrumbs follow the parentId ancestor chain with clickable links", async () => {
    const server = newServer();
    const ink = server.wiki.pages.find((each) => each.slug === "ink-suppliers");
    if (ink !== undefined) ink.parentId = "pg_press-checklist";
    const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_ana", server });
    await heading("Ink suppliers");
    const crumbs = screen.getByRole("navigation", { name: "Where the page is" });
    const parentLink = await within(crumbs).findByRole("link", { name: "Press checklist" });
    expect(within(crumbs).getByText("Ink suppliers").getAttribute("aria-current")).toBe("page");
    await app.user.click(parentLink);
    await waitFor(() => expect(app.address()).toBe(PAGE));
  });

  test("icon, preset cover, width toggle, favorites and template flag persist cleanly", async () => {
    window.localStorage.removeItem("vanr.wiki.pageWidth");
    const app = await renderApp({ path: EDIT, signedInAs: "usr_ana" });
    await title();

    // Add icon and verify persistence.
    await app.user.click(screen.getByRole("button", { name: "Add icon" }));
    await app.user.click(await screen.findByRole("button", { name: "📘" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.icon).toBe("📘"));

    // Add preset cover, then remove it.
    await app.user.click(screen.getByRole("button", { name: "Add cover" }));
    await app.user.click(await screen.findByRole("button", { name: "Ocean gradient" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.cover).toEqual({ kind: "preset", value: "ocean" }));
    expect((await screen.findByTestId("wiki-page-cover")).getAttribute("data-cover-preset")).toBe("ocean");
    await app.user.click(screen.getByRole("button", { name: "Remove cover" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.cover).toBeNull());

    // Toggle wide width and confirm localStorage persistence.
    await app.user.click(screen.getByRole("button", { name: "Wide page" }));
    expect(window.localStorage.getItem("vanr.wiki.pageWidth")).toBe("wide");
    expect(document.querySelector(".wiki-page__column")?.classList.contains("vr-screen--wide")).toBe(true);

    // Toggle favorite star.
    await app.user.click(screen.getByRole("button", { name: "Add to favorites" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.favoritedBy).toEqual(["usr_ana"]));
    await app.user.click(await screen.findByRole("button", { name: "Remove from favorites" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.favoritedBy).toEqual([]));

    // Toggle "Save as template" in the actions menu.
    await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Save as template" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.isTemplate).toBe(true));
    expect(within(await actions(app)).getByRole("menuitem", { name: "Remove from templates" })).toBeDefined();
    window.localStorage.removeItem("vanr.wiki.pageWidth");
  });

  test("cover upload passes channelId on channel pages and warns before uploading on private pages", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist !== undefined) checklist.access = { kind: "channel", channelId: "chn_print" };
    const app = await renderApp({ path: EDIT, signedInAs: "usr_ana", server });
    await title();
    await app.user.click(screen.getByRole("button", { name: "Add cover" }));
    fireEvent.change(await screen.findByTestId("wiki-cover-upload"), {
      target: { files: [new File(["png"], "banner.png", { type: "image/png" })] },
    });
    await waitFor(() =>
      expect(
        app.server.files.files.some((file) => file.title === "banner.png" && file.channelId === "chn_print"),
      ).toBe(true),
    );
    await waitFor(() => expect(app.server.wiki.pages[0]?.cover?.kind).toBe("file"));
    const img = (await screen.findByTestId("wiki-page-cover")).querySelector("img");
    expect(img?.getAttribute("src")).toContain("/blob?format=inline");
    app.unmount();

    // Private page: picking a file must warn first and wait for confirmation before uploading.
    const privateServer = newServer();
    const salaries = await renderApp({
      path: `${WIKI}/salaries?mode=edit`,
      signedInAs: "usr_ana",
      server: privateServer,
    });
    await title();
    await salaries.user.click(screen.getByRole("button", { name: "Add cover" }));
    fireEvent.change(await screen.findByTestId("wiki-cover-upload"), {
      target: { files: [new File(["png"], "secret.png", { type: "image/png" })] },
    });
    const warning = await screen.findByRole("alert");
    expect(within(warning).getByText("Upload image to workspace Drive?")).toBeDefined();
    expect(privateServer.calls.some((call) => call.method === "uploadFile")).toBe(false);
    await salaries.user.click(within(warning).getByRole("button", { name: "Upload image" }));
    await waitFor(() => expect(privateServer.calls.some((call) => call.method === "uploadFile")).toBe(true));
  });

  test("inline editor upload inherits channelId on channel pages, confirms on private pages, and blocks after 4409 lock", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = true;
    const wikiSocket = FakeCollabSocket as unknown as new (url: string) => WebSocket;

    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist !== undefined) checklist.access = { kind: "channel", channelId: "chn_print" };
    const app = await renderApp({ path: EDIT, signedInAs: "usr_ana", server, wikiSocket });
    await title();
    const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(editor.getAttribute("contenteditable")).toBe("true"));

    fireEvent.change(screen.getByTestId("wiki-upload-image"), {
      target: { files: [new File(["png"], "diagram.png", { type: "image/png" })] },
    });
    await waitFor(() =>
      expect(
        app.server.files.files.some((file) => file.title === "diagram.png" && file.channelId === "chn_print"),
      ).toBe(true),
    );
    await waitFor(() => expect(editor.querySelector('img[src*="/blob?format=inline"]')).not.toBeNull());

    // Simulate a 4409 lock from the collab server AND immediately trigger paste/input in the SAME
    // synchronous turn before React flushes setReadOnly(true) (A4): zero API calls.
    const callsBeforeLock = server.calls.filter((call) => call.method === "uploadFile").length;
    await act(async () => {
      FakeCollabSocket.instances.at(-1)?.serverClose(4409, "reconnect-read-only");
      fireEvent.paste(editor, {
        clipboardData: { files: [new File(["png"], "same-turn-lock.png", { type: "image/png" })], items: [] },
      });
      fireEvent.change(screen.getByTestId("wiki-upload-image"), {
        target: { files: [new File(["png"], "after-lock.png", { type: "image/png" })] },
      });
    });
    await waitFor(() => expect(editor.getAttribute("contenteditable")).toBe("false"));
    expect(server.calls.filter((call) => call.method === "uploadFile")).toHaveLength(callsBeforeLock);
    app.unmount();

    // A1: cached page says channel, but server changed page access to private before upload triggers.
    FakeCollabSocket.instances = [];
    const staleServer = newServer();
    const stalePage = staleServer.wiki.pages[0];
    if (stalePage !== undefined) stalePage.access = { kind: "channel", channelId: "chn_print" };
    const staleApp = await renderApp({ path: EDIT, signedInAs: "usr_ana", server: staleServer, wikiSocket });
    await title();
    const staleEditor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(staleEditor.getAttribute("contenteditable")).toBe("true"));
    // Mutate server-side access to private without triggering client refetch yet.
    if (stalePage !== undefined) {
      stalePage.access = { kind: "private", userIds: ["usr_ana"], agentIds: [] };
    }
    fireEvent.paste(staleEditor, {
      clipboardData: { files: [new File(["png"], "revalidated.png", { type: "image/png" })], items: [] },
    });
    const revalDialog = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
    expect(staleServer.calls.some((call) => call.method === "uploadFile")).toBe(false);
    await staleApp.user.click(within(revalDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(staleServer.calls.some((call) => call.method === "uploadFile")).toBe(false);
    staleApp.unmount();

    // Private page: upload must show ConfirmDialog before any uploadFile API call.
    FakeCollabSocket.instances = [];
    const privateServer = newServer();
    const salaries = await renderApp({
      path: `${WIKI}/salaries?mode=edit`,
      signedInAs: "usr_ana",
      server: privateServer,
      wikiSocket,
    });
    await title();
    const privateEditor = await screen.findByRole("textbox", { name: "Text of Salaries" });
    await waitFor(() => expect(privateEditor.getAttribute("contenteditable")).toBe("true"));

    fireEvent.change(screen.getByTestId("wiki-upload-attachment"), {
      target: { files: [new File(["pdf"], "payroll.pdf", { type: "application/pdf" })] },
    });
    const dialog = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
    expect(privateServer.calls.some((call) => call.method === "uploadFile")).toBe(false);
    await salaries.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(privateServer.calls.some((call) => call.method === "uploadFile")).toBe(false);

    fireEvent.change(screen.getByTestId("wiki-upload-attachment"), {
      target: { files: [new File(["pdf"], "payroll.pdf", { type: "application/pdf" })] },
    });
    const dialog2 = await screen.findByRole("alertdialog", { name: "Upload to workspace Drive?" });
    await salaries.user.click(within(dialog2).getByRole("button", { name: "Upload anyway" }));
    await waitFor(() =>
      expect(
        privateServer.files.files.some((file) => file.title === "payroll.pdf" && file.channelId === null),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(privateEditor.querySelector('a[href*="/blob?format=inline"]')?.textContent).toBe("payroll.pdf"),
    );
    salaries.unmount();
  });

  test("empty page templates apply workspace templates, surface audience errors, and populate starters in live edit", async () => {
    const server = newServer();
    server.wiki.pages.push(
      {
        workspaceId: "workspace_birchwood",
        id: "pg_blank",
        slug: "blank-page",
        title: "Untitled",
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
            title: "Untitled",
            body: "",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      },
      {
        workspaceId: "workspace_birchwood",
        id: "pg_tpl_restricted",
        slug: "restricted-template",
        title: "Secret template",
        folder: "",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        isTemplate: true,
        access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
        deletedAt: null,
        deletedBy: null,
        versions: [
          {
            version: 1,
            title: "Secret template",
            body: "Private template body.",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      },
      {
        workspaceId: "workspace_birchwood",
        id: "pg_tpl_open",
        slug: "weekly-template",
        title: "Weekly sync",
        folder: "",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        isTemplate: true,
        icon: "🗓️",
        deletedAt: null,
        deletedBy: null,
        versions: [
          {
            version: 1,
            title: "Weekly sync",
            body: "## Updates\n\nAll green.",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      },
    );
    const app = await renderApp({ path: `${WIKI}/blank-page?mode=edit`, signedInAs: "usr_ana", server });
    const strip = await screen.findByRole("region", { name: "Start with a template" });
    // Applying a restricted template onto a workspace-wide page shows a clear audience error.
    await app.user.click(within(strip).getByRole("button", { name: "Secret template" }));
    expect(await screen.findByText("This page reaches more people than the template allows.")).toBeDefined();

    // Applying a workspace-wide template fills body and icon via applyWikiTemplate.
    await app.user.click(within(strip).getByRole("button", { name: "Weekly sync" }));
    await waitFor(() =>
      expect(server.wiki.pages.find((each) => each.slug === "blank-page")?.versions.at(-1)?.body).toBe(
        "## Updates\n\nAll green.",
      ),
    );
    expect(server.wiki.pages.find((each) => each.slug === "blank-page")?.icon).toBe("🗓️");
    app.unmount();

    // Built-in starter populates the live Milkdown editor directly.
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = true;
    const liveServer = newServer();
    liveServer.wiki.pages.push({
      workspaceId: "workspace_birchwood",
      id: "pg_live_blank",
      slug: "live-blank",
      title: "Untitled",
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
          title: "Untitled",
          body: "",
          author: { type: "person", id: "usr_ana" },
          at: TEST_NOW.toISOString(),
          note: null,
        },
      ],
    });
    const liveApp = await renderApp({
      path: `${WIKI}/live-blank?mode=edit`,
      signedInAs: "usr_ana",
      server: liveServer,
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Text of Untitled" }).getAttribute("contenteditable")).toBe(
        "true",
      ),
    );
    const liveStrip = await screen.findByRole("region", { name: "Start with a template" });
    await liveApp.user.click(within(liveStrip).getByRole("button", { name: "Meeting notes" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Text of Untitled" }).textContent).toContain("Agenda"),
    );
  });

  test("pending starter template is cancelled on sync when peer Yjs content exists, preserving the Yjs replica", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = false;
    FakeCollabSocket.seed = seedBlocks([{ type: "paragraph", text: "Peer draft text" }]);
    try {
      const server = newServer();
      server.wiki.pages.push({
        workspaceId: "workspace_birchwood",
        id: "pg_sync_guard",
        slug: "sync-guard",
        title: "Untitled",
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
            title: "Untitled",
            body: "",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      });
      const app = await renderApp({
        path: `${WIKI}/sync-guard?mode=edit`,
        signedInAs: "usr_ana",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      const strip = await screen.findByRole("region", { name: "Start with a template" });
      await app.user.click(within(strip).getByRole("button", { name: "Meeting notes" }));

      const replica = new Y.Doc();
      seedBlocks([{ type: "paragraph", text: "Peer draft text" }])(replica);
      const sock = FakeCollabSocket.instances[0];
      expect(sock).toBeDefined();
      const sentSyncUpdates: Uint8Array[] = [];
      if (sock !== undefined) {
        const origSend = sock.send.bind(sock);
        sock.send = (data: Uint8Array | ArrayBuffer) => {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          // Inspect Hocuspocus Sync (0) + Update (2) packets; none should carry starter content.
          const text = new TextDecoder().decode(bytes);
          if (text.includes("Agenda")) sentSyncUpdates.push(bytes);
          origSend(data);
        };
        await act(async () => sock.open());
      }

      await waitFor(() =>
        expect(screen.getByRole("textbox", { name: "Text of Untitled" }).textContent).toContain(
          "Peer draft text",
        ),
      );
      expect(
        await screen.findByText("This page already has content, so the template was not applied."),
      ).toBeDefined();
      expect(screen.getByRole("textbox", { name: "Text of Untitled" }).textContent).not.toContain("Agenda");
      expect(sentSyncUpdates).toHaveLength(0);
      expect(replica.getXmlFragment("prosemirror").toString()).toContain("Peer draft text");
      replica.destroy();
    } finally {
      FakeCollabSocket.seed = null;
      FakeCollabSocket.autoOpen = true;
    }
  });

  test("pending starter template applies once delayed socket syncs and editor mounts (empty fragment and empty paragraph) and drops silently on readonly", async () => {
    const cases: { name: string; seed: ((doc: Y.Doc) => void) | null }[] = [
      { name: "empty-fragment", seed: null },
      { name: "empty-paragraph", seed: seedBlocks([{ type: "paragraph", text: "" }]) },
    ];
    try {
      for (const item of cases) {
        FakeCollabSocket.instances = [];
        FakeCollabSocket.nextScope = "read-write";
        FakeCollabSocket.failHandshake = false;
        FakeCollabSocket.autoOpen = false;
        FakeCollabSocket.seed = item.seed;
        const server = newServer();
        server.wiki.pages.push({
          workspaceId: "workspace_birchwood",
          id: `pg_${item.name}`,
          slug: item.name,
          title: "Untitled",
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
              title: "Untitled",
              body: "",
              author: { type: "person", id: "usr_ana" },
              at: TEST_NOW.toISOString(),
              note: null,
            },
          ],
        });
        const app = await renderApp({
          path: `${WIKI}/${item.name}?mode=edit`,
          signedInAs: "usr_ana",
          server,
          wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
        });
        const strip = await screen.findByRole("region", { name: "Start with a template" });
        await app.user.click(within(strip).getByRole("button", { name: "Meeting notes" }));

        const sock = FakeCollabSocket.instances[0];
        expect(sock).toBeDefined();
        const sentStarterUpdates: Uint8Array[] = [];
        if (sock !== undefined) {
          const origSend = sock.send.bind(sock);
          sock.send = (data: Uint8Array | ArrayBuffer) => {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            if (new TextDecoder().decode(bytes).includes("Agenda")) sentStarterUpdates.push(bytes);
            origSend(data);
          };
          await act(async () => sock.open());
        }

        await waitFor(() =>
          expect(screen.getByRole("textbox", { name: "Text of Untitled" }).textContent).toContain("Agenda"),
        );
        await waitFor(() => expect(sentStarterUpdates.length).toBeGreaterThan(0));
        expect(screen.queryByRole("alert")).toBeNull();
        app.unmount();
      }

      // Readonly live session discards pending starter silently with no content warning.
      FakeCollabSocket.instances = [];
      FakeCollabSocket.nextScope = "readonly";
      FakeCollabSocket.failHandshake = false;
      FakeCollabSocket.autoOpen = false;
      FakeCollabSocket.seed = null;
      const roServer = newServer();
      roServer.wiki.pages.push({
        workspaceId: "workspace_birchwood",
        id: "pg_ro_starter",
        slug: "ro-starter",
        title: "Untitled",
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
            title: "Untitled",
            body: "",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      });
      const roApp = await renderApp({
        path: `${WIKI}/ro-starter?mode=edit`,
        signedInAs: "usr_ana",
        server: roServer,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      const roStrip = await screen.findByRole("region", { name: "Start with a template" });
      await roApp.user.click(within(roStrip).getByRole("button", { name: "Meeting notes" }));
      const roSock = FakeCollabSocket.instances[0];
      const roSent: Uint8Array[] = [];
      if (roSock !== undefined) {
        const origSend = roSock.send.bind(roSock);
        roSock.send = (data: Uint8Array | ArrayBuffer) => {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          if (new TextDecoder().decode(bytes).includes("Agenda")) roSent.push(bytes);
          origSend(data);
        };
        await act(async () => roSock.open());
      }
      await waitFor(() => expect(screen.queryByRole("region", { name: "Start with a template" })).toBeNull());
      expect(screen.queryByRole("alert")).toBeNull();
      expect(roSent).toHaveLength(0);
    } finally {
      FakeCollabSocket.seed = null;
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
    }
  });

  test("governed policy restricts Notion header/template controls to governors while archived docs remain editable", async () => {
    const server = newServer();
    const blank = (
      slug: string,
      title: string,
      docKind: "doc" | "policy",
      docStatus: "official" | "archived" | "draft",
      officialVersion: number | null = docStatus === "official" ? 1 : null,
    ) => ({
      workspaceId: "workspace_birchwood",
      id: `pg_${slug}`,
      slug,
      title,
      docKind,
      docStatus,
      officialVersion,
      folder: "",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      deletedAt: null,
      deletedBy: null,
      versions:
        officialVersion !== null && docStatus === "draft"
          ? [
              {
                version: 1,
                title,
                body: "Official v1",
                author: { type: "person" as const, id: "usr_ana" },
                at: TEST_NOW.toISOString(),
                note: "promoted",
              },
              {
                version: 2,
                title,
                body: "",
                author: { type: "person" as const, id: "usr_ana" },
                at: TEST_NOW.toISOString(),
                note: null,
              },
            ]
          : [
              {
                version: 1,
                title,
                body: "",
                author: { type: "person" as const, id: "usr_iris" },
                at: TEST_NOW.toISOString(),
                note: null,
              },
            ],
    });
    server.wiki.pages.push(
      blank("official-policy", "Official policy", "policy", "official"),
      blank("in-review-policy", "In-review policy", "policy", "draft", 1),
      blank("archived-policy", "Archived policy", "policy", "archived"),
      blank("archived-doc", "Archived doc", "doc", "archived"),
    );

    for (const slug of ["official-policy", "in-review-policy", "archived-policy"] as const) {
      const app = await renderApp({ path: `${WIKI}/${slug}?mode=edit`, signedInAs: "usr_iris", server });
      await title();
      expect(screen.queryByRole("button", { name: "Add icon" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Add cover" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Start with a template" })).toBeNull();
      expect(within(await actions(app)).queryByRole("menuitem", { name: "Save as template" })).toBeNull();
      app.unmount();
    }

    const docApp = await renderApp({
      path: `${WIKI}/archived-doc?mode=edit`,
      signedInAs: "usr_iris",
      server,
    });
    await title();
    expect(screen.getByRole("button", { name: "Add icon" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Add cover" })).toBeDefined();
    expect(screen.getByRole("region", { name: "Start with a template" })).toBeDefined();
    expect(within(await actions(docApp)).getByRole("menuitem", { name: "Save as template" })).toBeDefined();
    docApp.unmount();

    // Header "Make official" shortcut is offered to governors when clean, and hidden from non-governors.
    const govApp = await renderApp({ path: `${WIKI}/press-checklist`, signedInAs: "usr_ana", server });
    await heading();
    expect(screen.getByRole("button", { name: "Make official" })).toBeDefined();
    govApp.unmount();

    await renderApp({ path: `${WIKI}/press-checklist`, signedInAs: "usr_iris", server });
    await heading();
    expect(screen.queryByRole("button", { name: "Make official" })).toBeNull();
  });

  test("cover upload rejects text/plain before private warning or upload and rejects non-image Drive responses while preserving previous cover", async () => {
    const server = newServer();
    const salaries = server.wiki.pages.find((each) => each.slug === "salaries");
    if (salaries !== undefined) salaries.cover = { kind: "preset", value: "sage" };
    const app = await renderApp({ path: `${WIKI}/salaries?mode=edit`, signedInAs: "usr_ana", server });
    await title();
    await app.user.click(screen.getByRole("button", { name: "Change cover" }));
    fireEvent.change(await screen.findByTestId("wiki-cover-upload"), {
      target: { files: [new File(["hello"], "note.txt", { type: "text/plain" })] },
    });
    expect(await screen.findByText("Pick a PNG, JPEG, WebP, GIF, or AVIF image.")).toBeDefined();
    expect(screen.queryByText("Upload image to workspace Drive?")).toBeNull();
    expect(server.calls.some((call) => call.method === "uploadFile")).toBe(false);
    expect(salaries?.cover).toEqual({ kind: "preset", value: "sage" });

    // Spoofed image/jpeg that Drive detects as image/heic must be rejected before patching cover.
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const fetch = origFetch(jar);
      return async (url, options) => {
        const res = await fetch(url, options);
        if (new URL(String(url), "https://vanr.test").pathname.endsWith("/files/files") && res.ok) {
          const data = (await res.json()) as { content: { detectedType: string | null } };
          data.content.detectedType = "image/heic";
          return Response.json(data, { status: res.status });
        }
        return res;
      };
    };
    app.unmount();
    const app2 = await renderApp({ path: `${WIKI}/salaries?mode=edit`, signedInAs: "usr_ana", server });
    await title();
    await app2.user.click(screen.getByRole("button", { name: "Change cover" }));
    fireEvent.change(await screen.findByTestId("wiki-cover-upload"), {
      target: { files: [new File(["heic-bytes"], "photo.jpg", { type: "image/jpeg" })] },
    });
    const warning = await screen.findByRole("alert");
    await app2.user.click(within(warning).getByRole("button", { name: "Upload image" }));
    expect(await screen.findByText("Pick a PNG, JPEG, WebP, GIF, or AVIF image.")).toBeDefined();
    expect(server.calls.some((call) => call.method === "updateWikiPageMeta")).toBe(false);
    expect(salaries?.cover).toEqual({ kind: "preset", value: "sage" });
  });

  test("clicking a workspace template right after typing a title waits for rename and uses its new version even with delayed refetch", async () => {
    const server = newServer();
    server.wiki.pages.push(
      {
        workspaceId: "workspace_birchwood",
        id: "pg_race_blank",
        slug: "race-blank",
        title: "Untitled",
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
            title: "Untitled",
            body: "",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      },
      {
        workspaceId: "workspace_birchwood",
        id: "pg_race_tpl",
        slug: "weekly-race",
        title: "Weekly race",
        folder: "",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        isTemplate: true,
        deletedAt: null,
        deletedBy: null,
        versions: [
          {
            version: 1,
            title: "Weekly race",
            body: "## Race ok",
            author: { type: "person", id: "usr_ana" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      },
    );
    const app = await renderApp({ path: `${WIKI}/race-blank?mode=edit`, signedInAs: "usr_ana", server });
    const field = await title();
    await app.user.clear(field);
    await app.user.type(field, "Sprint plan");

    const heldRename = server.hold("renameWikiPage");
    const heldRefetch = server.hold("getWikiPage");
    const strip = await screen.findByRole("region", { name: "Start with a template" });
    await app.user.click(within(strip).getByRole("button", { name: "Weekly race" }));
    // Rename is in flight; applyWikiTemplate must not fire prematurely with stale parentVersion 1.
    expect(server.calls.some((call) => call.method === "renameWikiPage")).toBe(true);
    expect(server.calls.some((call) => call.method === "applyWikiTemplate")).toBe(false);

    // Release rename while getWikiPage refetch stays delayed (React state still holds version 1).
    heldRename.release();
    await waitFor(() =>
      expect(
        server.calls.some((call) => call.method === "applyWikiTemplate" && call.params.parentVersion === 2),
      ).toBe(true),
    );
    expect(server.wiki.pages.find((each) => each.slug === "race-blank")?.versions.at(-1)?.body).toBe(
      "## Race ok",
    );
    heldRefetch.release();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  test("agentEdits menu item is hidden when not editable and loosening to direct requires confirmation", async () => {
    // Plain member (Íris) on Ana's page: agentEditsEditable is false, so the menu item is hidden.
    const irisApp = await renderApp({ path: PAGE, signedInAs: "usr_iris" });
    await heading();
    const irisMenu = await actions(irisApp);
    expect(
      within(irisMenu).queryByRole("menuitem", { name: "Agents propose changes instead" }) === null,
    ).toBe(true);
    expect(within(irisMenu).queryByRole("menuitem", { name: "Let agents edit directly" }) === null).toBe(
      true,
    );
    irisApp.unmount();

    // Admin (Ana): tightening direct -> propose runs directly with no confirmation dialog.
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    await heading();
    const menu = await actions(app);
    await app.user.click(within(menu).getByRole("menuitem", { name: "Agents propose changes instead" }));
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    await waitFor(() => expect(app.server.wiki.pages[0]?.agentEdits).toBe("propose"));
    const metaCallsAfterTighten = app.server.calls.filter((c) => c.method === "updateWikiPageMeta").length;

    // Loosening propose -> direct opens ConfirmDialog; cancelling sends no PATCH.
    const menu2 = await actions(app);
    await app.user.click(within(menu2).getByRole("menuitem", { name: "Let agents edit directly" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Let agents edit Press checklist directly?",
    });
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(app.server.wiki.pages[0]?.agentEdits).toBe("propose");
    expect(app.server.calls.filter((c) => c.method === "updateWikiPageMeta")).toHaveLength(
      metaCallsAfterTighten,
    );

    // Confirming sends the PATCH and switches agentEdits back to direct.
    const menu3 = await actions(app);
    await app.user.click(within(menu3).getByRole("menuitem", { name: "Let agents edit directly" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Let agents edit Press checklist directly?",
    });
    await app.user.click(within(confirmDialog).getByRole("button", { name: "Allow direct edits" }));
    await waitFor(() => expect(app.server.wiki.pages[0]?.agentEdits).toBe("direct"));
    expect(app.server.calls.filter((c) => c.method === "updateWikiPageMeta")).toHaveLength(
      metaCallsAfterTighten + 1,
    );
  });

  test("live 4409 (read-only lock) hides agentEdits from the page actions menu", async () => {
    try {
      FakeCollabSocket.instances = [];
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.failHandshake = false;
      FakeCollabSocket.autoOpen = true;
      const server = newServer();
      server.wiki.pages.push({
        workspaceId: "workspace_birchwood",
        id: "pg_iris_draft",
        slug: "iris-draft",
        title: "Iris draft",
        folder: "",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        agentEdits: "propose",
        deletedAt: null,
        deletedBy: null,
        versions: [
          {
            version: 1,
            title: "Iris draft",
            body: "Draft text",
            author: { type: "person", id: "usr_iris" },
            at: TEST_NOW.toISOString(),
            note: null,
          },
        ],
      });
      const app = await renderApp({
        path: `${WIKI}/iris-draft`,
        signedInAs: "usr_iris",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await heading("Iris draft");
      await waitFor(() => expect(FakeCollabSocket.instances).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe("Connecting…"));
      expect(
        within(await actions(app)).getByRole("menuitem", { name: "Let agents edit directly" }),
      ).toBeDefined();
      await app.user.keyboard("{Escape}");

      FakeCollabSocket.nextScope = "readonly";
      await act(async () => FakeCollabSocket.instances[0]?.serverClose(4409, "reconnect-read-only"));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Edit" }) === null).toBe(true));
      const menuAfterLock = await actions(app);
      expect(
        within(menuAfterLock).queryByRole("menuitem", { name: "Let agents edit directly" }) === null,
      ).toBe(true);
      expect(
        within(menuAfterLock).queryByRole("menuitem", { name: "Agents propose changes instead" }) === null,
      ).toBe(true);
    } finally {
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
      FakeCollabSocket.failHandshake = false;
    }
  });

  test("live 4414 (outdated schema) closes open agentEdits confirmation dialog without firing PATCH", async () => {
    try {
      FakeCollabSocket.instances = [];
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.failHandshake = false;
      FakeCollabSocket.autoOpen = true;
      const server = newServer();
      if (server.wiki.pages[0] !== undefined) server.wiki.pages[0].agentEdits = "propose";
      const app = await renderApp({
        path: PAGE,
        signedInAs: "usr_ana",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await heading();
      await waitFor(() => expect(FakeCollabSocket.instances).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe("Connecting…"));
      await app.user.click(
        within(await actions(app)).getByRole("menuitem", { name: "Let agents edit directly" }),
      );
      expect(
        await screen.findByRole("alertdialog", { name: "Let agents edit Press checklist directly?" }),
      ).toBeDefined();
      await act(async () => FakeCollabSocket.instances[0]?.serverClose(4414, "outdated-schema"));
      await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
      expect(server.calls.filter((c) => c.method === "updateWikiPageMeta")).toHaveLength(0);
    } finally {
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
      FakeCollabSocket.failHandshake = false;
    }
  });

  test("archiving and returning to draft closes open agentEdits confirmation dialog and never reopens it", async () => {
    const server = newServer();
    server.wiki.pages.push({
      workspaceId: "workspace_birchwood",
      id: "pg_iris_archive",
      slug: "iris-archive",
      title: "Iris archive",
      folder: "",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      docStatus: "draft",
      agentEdits: "propose",
      deletedAt: null,
      deletedBy: null,
      versions: [
        {
          version: 1,
          title: "Iris archive",
          body: "Draft body",
          author: { type: "person", id: "usr_iris" },
          at: TEST_NOW.toISOString(),
          note: null,
        },
      ],
    });
    const app = await renderApp({
      path: `${WIKI}/iris-archive`,
      signedInAs: "usr_iris",
      server,
    });
    await heading("Iris archive");
    await app.user.click(
      within(await actions(app)).getByRole("menuitem", { name: "Let agents edit directly" }),
    );
    expect(
      await screen.findByRole("alertdialog", { name: "Let agents edit Iris archive directly?" }),
    ).toBeDefined();

    const isPageQuery = (query: { queryKey: readonly unknown[] }) => query.queryKey[2] === "getWikiPage";
    const target = server.wiki.pages.find((each) => each.slug === "iris-archive");
    if (target !== undefined) target.docStatus = "archived";
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ predicate: isPageQuery });
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));

    if (target !== undefined) target.docStatus = "draft";
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ predicate: isPageQuery });
    });
    await waitFor(() =>
      expect(
        app.runtime.queryClient
          .getQueryCache()
          .findAll({ predicate: isPageQuery })
          .every((query) => query.state.fetchStatus === "idle"),
      ).toBe(true),
    );
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    // Menu item is available again after returning to draft, without auto-reopening the old dialog.
    expect(
      within(await actions(app)).getByRole("menuitem", { name: "Let agents edit directly" }),
    ).toBeDefined();
  });

  test("a page that fails to load says so and tries again", async () => {
    const server = newServer();
    server.force("getWikiPage", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The page could not be loaded")).toBeDefined();
    server.unforce("getWikiPage");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await heading()).toBeDefined();
  });

  test("creating a subpage from [[ on a restricted page inherits parentId and parent access", async () => {
    const server = newServer();
    server.wiki.pages.push({
      workspaceId: "workspace_birchwood",
      id: "pg_secret_parent",
      slug: "secret-parent",
      title: "Secret parent",
      folder: "Private",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
      deletedAt: null,
      deletedBy: null,
      versions: [
        {
          version: 1,
          title: "Secret parent",
          body: "[[New Secret Child",
          author: { type: "person", id: "usr_ana" },
          at: TEST_NOW.toISOString(),
          note: null,
        },
      ],
    });

    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.seed = seedBlocks([{ type: "paragraph", text: "[[Child Spe" }]);
    try {
      await renderApp({
        path: `${WIKI}/secret-parent?mode=edit`,
        signedInAs: "usr_ana",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await screen.findByRole("heading", { level: 1, name: "Secret parent" });

      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "Text of Secret parent" }).getAttribute("contenteditable"),
        ).toBe("true"),
      );
      const editorEl = screen.getByRole("textbox", { name: "Text of Secret parent" });
      await waitFor(() => expect(editorEl.textContent).toContain("[[Child Spe"));

      // Focus the editor and move the caret to the end of `[[Child Spe`, then finish typing `c`.
      editorEl.focus();
      const textNode = editorEl.querySelector("p")?.firstChild;
      if (textNode) {
        textNode.textContent = "[[Child Spec";
        const range = document.createRange();
        range.setStart(textNode, textNode.textContent.length);
        range.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      fireEvent.input(editorEl, { data: "c", inputType: "insertText" });
      fireEvent.keyUp(editorEl, { key: "c" });
      const option = await screen.findByRole("option", { name: "Create subpage “Child Spec”" });
      fireEvent.mouseDown(option);

      await waitFor(() =>
        expect(
          server.calls.some(
            (call) =>
              call.method === "createWikiPage" &&
              call.params.title === "Child Spec" &&
              call.params.parentId === "pg_secret_parent" &&
              call.params.inheritParentAccess === true,
          ),
        ).toBe(true),
      );
      const child = server.wiki.pages.find((page) => page.title === "Child Spec");
      expect(child?.parentId).toBe("pg_secret_parent");
      expect(child?.access).toEqual({ kind: "private", userIds: ["usr_ana"], agentIds: [] });
    } finally {
      FakeCollabSocket.seed = null;
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
    }
  });

  test("A1: collab close 4409 synchronously blocks menu subpage creation and Yjs writes in the same tick", async () => {
    const server = newServer();
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.seed = seedBlocks([{ type: "paragraph", text: "[[Locked Spe" }]);
    try {
      await renderApp({
        path: `${WIKI}/press-checklist?mode=edit`,
        signedInAs: "usr_ana",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await screen.findByRole("heading", { level: 1, name: "Press checklist" });
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "Text of Press checklist" }).getAttribute("contenteditable"),
        ).toBe("true"),
      );
      const editorEl = screen.getByRole("textbox", { name: "Text of Press checklist" });
      await waitFor(() => expect(editorEl.textContent).toContain("[[Locked Spe"));

      editorEl.focus();
      const textNode = editorEl.querySelector("p")?.firstChild;
      if (textNode) {
        textNode.textContent = "[[Locked Spec";
        const range = document.createRange();
        range.setStart(textNode, textNode.textContent.length);
        range.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      fireEvent.input(editorEl, { data: "c", inputType: "insertText" });
      fireEvent.keyUp(editorEl, { key: "c" });
      const option = await screen.findByRole("option", { name: "Create subpage “Locked Spec”" });

      const ws = FakeCollabSocket.instances[0];
      expect(ws).toBeDefined();
      const sentAfterLock: Uint8Array[] = [];
      if (ws !== undefined) {
        const origSend = ws.send.bind(ws);
        ws.send = (data: Uint8Array | ArrayBuffer) => {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          sentAfterLock.push(bytes);
          origSend(data);
        };
      }

      // Fire 4409 and click the still-mounted option in the EXACT same synchronous tick before React re-renders.
      act(() => {
        ws?.serverClose(4409, "page_locked");
        fireEvent.mouseDown(option);
        fireEvent.keyDown(editorEl, { key: "Enter" });
      });

      await waitFor(() => expect(screen.queryByRole("option", { name: /Locked Spec/ })).toBeNull());
      expect(server.calls.some((call) => call.method === "createWikiPage")).toBe(false);
      expect(sentAfterLock).toEqual([]);
    } finally {
      FakeCollabSocket.seed = null;
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
    }
  });

  test("A5: missing parent page id blocks quick subpage creation instead of creating an open root page", async () => {
    const server = newServer();
    const baseDetail = (
      server.wiki as unknown as { detail: (...args: unknown[]) => Record<string, unknown> }
    ).detail.bind(server.wiki);
    (server.wiki as unknown as { detail: (...args: unknown[]) => Record<string, unknown> }).detail = (
      ...args: unknown[]
    ) => {
      const result = { ...baseDetail(...args) };
      delete result.id;
      return result;
    };

    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.seed = seedBlocks([{ type: "paragraph", text: "[[Orphan Spe" }]);
    try {
      await renderApp({
        path: `${WIKI}/press-checklist?mode=edit`,
        signedInAs: "usr_ana",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await screen.findByRole("heading", { level: 1, name: "Press checklist" });
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "Text of Press checklist" }).getAttribute("contenteditable"),
        ).toBe("true"),
      );
      const editorEl = screen.getByRole("textbox", { name: "Text of Press checklist" });
      await waitFor(() => expect(editorEl.textContent).toContain("[[Orphan Spe"));

      editorEl.focus();
      const textNode = editorEl.querySelector("p")?.firstChild;
      if (textNode) {
        textNode.textContent = "[[Orphan Spec";
        const range = document.createRange();
        range.setStart(textNode, textNode.textContent.length);
        range.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      fireEvent.input(editorEl, { data: "c", inputType: "insertText" });
      fireEvent.keyUp(editorEl, { key: "c" });
      await new Promise((r) => setTimeout(r, 80));

      expect(screen.queryByRole("option", { name: /Create subpage/ })).toBeNull();
      expect(server.calls.some((call) => call.method === "createWikiPage")).toBe(false);
    } finally {
      FakeCollabSocket.seed = null;
      FakeCollabSocket.nextScope = "read-write";
      FakeCollabSocket.autoOpen = true;
    }
  });

  describe("automatic table of contents (PageToc)", () => {
    const withViewport = (narrow: boolean) => {
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: narrow && query === "(max-width: 1199px)",
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
      return () => {
        window.matchMedia = original;
      };
    };

    test("renders headings, navigates on click (including duplicate names), collapses/expands, and hides when the About panel opens", async () => {
      const restoreViewport = withViewport(false);
      const server = newServer();
      const last = server.wiki.pages[0]?.versions.at(-1);
      if (last !== undefined) {
        last.body = "## Overview\n\nIntro.\n\n### Notes\n\nFirst notes.\n\n### Notes\n\nSecond notes.\n";
      }
      const hit: number[] = [];
      const original = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        hit.push([...document.querySelectorAll(".wiki-prose h2, .wiki-prose h3")].indexOf(this));
      };
      try {
        const app = await renderApp({ path: PAGE, server, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        const toc = await screen.findByRole("navigation", { name: "Table of contents" });
        const buttons = within(toc).getAllByRole("button");
        expect(buttons.map((b) => b.textContent)).toEqual(["Overview", "Notes", "Notes"]);
        expect(buttons[0]?.getAttribute("aria-current")).toBe("location");

        // Clicking the 2nd "Notes" scrolls to the 2nd Notes heading (index 2) and updates aria-current.
        await app.user.click(buttons[2] as HTMLElement);
        expect(hit).toEqual([2]);
        expect(buttons[2]?.getAttribute("aria-current")).toBe("location");
        expect(buttons[0]?.hasAttribute("aria-current")).toBe(false);

        // Collapse and expand the TOC discreetly.
        await app.user.click(screen.getByRole("button", { name: "Hide table of contents" }));
        expect(screen.queryByRole("navigation", { name: "Table of contents" })).toBeNull();
        await app.user.click(screen.getByRole("button", { name: "Show table of contents" }));
        expect(screen.getByRole("navigation", { name: "Table of contents" })).toBeDefined();

        // Opening any About drawer automatically hides PageToc so it never overlaps text or the panel.
        await app.user.click(within(await actions(app)).getByRole("menuitem", { name: "Version history" }));
        await screen.findByRole("dialog", { name: "History of Press checklist" });
        expect(screen.queryByRole("navigation", { name: "Table of contents" })).toBeNull();
        expect(document.querySelector(".wiki-toc")).toBeNull();

        // Closing the About drawer brings PageToc back.
        await app.user.click(screen.getByRole("button", { name: "Close" }));
        expect(await screen.findByRole("navigation", { name: "Table of contents" })).toBeDefined();
      } finally {
        HTMLElement.prototype.scrollIntoView = original;
        restoreViewport();
      }
    });

    test("does not render when the page has fewer than 2 headings or on narrow viewports", async () => {
      const restoreWide = withViewport(false);
      try {
        const server = newServer();
        const last = server.wiki.pages[0]?.versions.at(-1);
        if (last !== undefined) last.body = "## Only one heading\n\nBody text.";
        const app1 = await renderApp({ path: PAGE, server, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        expect(screen.queryByRole("navigation", { name: "Table of contents" })).toBeNull();
        app1.unmount();
      } finally {
        restoreWide();
      }

      // With >= 2 headings on a narrow viewport (e.g. 820x900), PageToc stays hidden.
      const restoreNarrow = withViewport(true);
      try {
        const server2 = newServer();
        await renderApp({ path: PAGE, server: server2, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        expect(screen.queryByRole("navigation", { name: "Table of contents" })).toBeNull();
      } finally {
        restoreNarrow();
      }
    });

    test("tracks active section via IntersectionObserver and disconnects cleanly on unmount", async () => {
      const restoreViewport = withViewport(false);
      const observed: Element[] = [];
      let disconnected = 0;
      let callback: IntersectionObserverCallback | null = null;
      const OriginalIO = globalThis.IntersectionObserver;
      globalThis.IntersectionObserver = class FakeIntersectionObserver {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {
          disconnected += 1;
        }
        takeRecords() {
          return [];
        }
        readonly root = null;
        readonly rootMargin = "";
        readonly thresholds = [0, 1];
      } as unknown as typeof IntersectionObserver;

      try {
        const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        const toc = await screen.findByRole("navigation", { name: "Table of contents" });
        await waitFor(() => expect(observed.length).toBeGreaterThanOrEqual(2));

        const afterHeading = observed.find((el) => el.textContent?.trim() === "After");
        expect(afterHeading).toBeDefined();
        await act(async () => {
          callback?.(
            [
              {
                target: afterHeading as Element,
                isIntersecting: true,
              } as IntersectionObserverEntry,
            ],
            {} as IntersectionObserver,
          );
        });
        expect(within(toc).getByRole("button", { name: "After" }).getAttribute("aria-current")).toBe(
          "location",
        );

        app.unmount();
        expect(disconnected).toBeGreaterThan(0);
      } finally {
        globalThis.IntersectionObserver = OriginalIO;
        restoreViewport();
      }
    });

    test("S3/A5: PageToc indexes and scrolls H1–H4 headings without being shifted by H5–H6 headings of the same name", async () => {
      const restoreViewport = withViewport(false);
      const server = newServer();
      const last = server.wiki.pages[0]?.versions.at(-1);
      if (last !== undefined) {
        last.body =
          "##### Details\n\nDeep note.\n\n## Details\n\nSection two.\n\n### Details\n\nSection three.\n";
      }
      const scrolledTags: string[] = [];
      const original = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        scrolledTags.push(this.tagName);
      };
      try {
        const app = await renderApp({ path: PAGE, server, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        const toc = await screen.findByRole("navigation", { name: "Table of contents" });
        const buttons = within(toc).getAllByRole("button");
        expect(buttons.map((b) => b.textContent)).toEqual(["Details", "Details"]);

        await app.user.click(buttons[0] as HTMLElement);
        await app.user.click(buttons[1] as HTMLElement);
        expect(scrolledTags).toEqual(["H2", "H3"]);
      } finally {
        HTMLElement.prototype.scrollIntoView = original;
        restoreViewport();
      }
    });

    test("S4/A6: headings containing wiki links appear with visible labels, scroll accurately, and update aria-current via IntersectionObserver", async () => {
      const restoreViewport = withViewport(false);
      const server = newServer();
      const last = server.wiki.pages[0]?.versions.at(-1);
      if (last !== undefined) {
        last.body =
          "## [[Details]]\n\nFirst section.\n\n### Open [[press-checklist|more]] info\n\nSecond section.\n";
      }

      const observed: Element[] = [];
      let callback: IntersectionObserverCallback | null = null;
      const OriginalIO = globalThis.IntersectionObserver;
      globalThis.IntersectionObserver = class FakeIntersectionObserver {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
        readonly root = null;
        readonly rootMargin = "";
        readonly thresholds = [0, 1];
      } as unknown as typeof IntersectionObserver;

      const scrolledTags: string[] = [];
      const originalScroll = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        scrolledTags.push(this.tagName);
      };

      try {
        const app = await renderApp({ path: PAGE, server, signedInAs: "usr_ana" });
        await screen.findByRole("textbox", { name: "Text of Press checklist" });
        const toc = await screen.findByRole("navigation", { name: "Table of contents" });
        const buttons = within(toc).getAllByRole("button");
        expect(buttons.map((b) => b.textContent)).toEqual(["Details", "Open more info"]);

        await app.user.click(buttons[0] as HTMLElement);
        await app.user.click(buttons[1] as HTMLElement);
        expect(scrolledTags).toEqual(["H2", "H3"]);

        await waitFor(() => expect(observed).toHaveLength(2));
        const h2 = observed.find((el) => el.tagName === "H2");
        const h3 = observed.find((el) => el.tagName === "H3");
        expect(h2).toBeDefined();
        expect(h3).toBeDefined();

        await act(async () => {
          callback?.(
            [
              { target: h2 as Element, isIntersecting: true } as IntersectionObserverEntry,
              { target: h3 as Element, isIntersecting: false } as IntersectionObserverEntry,
            ],
            {} as IntersectionObserver,
          );
        });
        expect(within(toc).getByRole("button", { name: "Details" }).getAttribute("aria-current")).toBe(
          "location",
        );

        await act(async () => {
          callback?.(
            [
              { target: h2 as Element, isIntersecting: false } as IntersectionObserverEntry,
              { target: h3 as Element, isIntersecting: true } as IntersectionObserverEntry,
            ],
            {} as IntersectionObserver,
          );
        });
        expect(within(toc).getByRole("button", { name: "Open more info" }).getAttribute("aria-current")).toBe(
          "location",
        );
      } finally {
        HTMLElement.prototype.scrollIntoView = originalScroll;
        globalThis.IntersectionObserver = OriginalIO;
        restoreViewport();
      }
    });
  });
});
