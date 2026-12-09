// What the shell adds around every screen: the open tabs, the command palette, the list's shortcut,
// how the interface looks and the floating run panel.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, renderApp, setViewportWidth } from "../../test/app.tsx";
import { APPEARANCE, readAppearance } from "../app/theme.tsx";
import { memoryStore, STORAGE_KEYS } from "../platform/storage.ts";
import { foldText, rankPaletteItems } from "./CommandPalette.tsx";

const WS = "workspace_birchwood";
const HOME = `/workspace/${WS}`;
const open = (path = HOME, options: Partial<Parameters<typeof renderApp>[0]> = {}) =>
  renderApp({ path, signedInAs: "usr_ana", ...options });
const tabs = () => within(screen.getByRole("tablist", { name: "Open tabs" })).getAllByRole("tab");
/** The titles, without the unread counts. */
const names = () => tabs().map((tab) => tab.getAttribute("title"));
const selected = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true");
const visit = (app: App, path: string) =>
  act(() => app.runtime.router.navigate({ to: `${HOME}${path}` as "/" }));
const list = () => screen.queryByRole("region", { name: "Channels" });

afterEach(() => setViewportWidth(1024));

describe("the open tabs", () => {
  test("arriving at a place opens its tab, and going back to it selects the same one", async () => {
    const app = await open();
    await waitFor(() => expect(names()).toEqual(["Home"]));
    await visit(app, "/channel/ch_general");
    await visit(app, "/channel/ch_print");
    await visit(app, "/settings/members");
    await visit(app, "/settings/profile");
    await waitFor(() => expect(names()).toEqual(["Home", "general", "print-queue", "Members", "Profile"]));
    await act(async () => app.runtime.router.history.back());
    await waitFor(() => expect(selected()?.getAttribute("aria-label")).toBe("Members"));
    await act(async () => app.runtime.router.history.forward());
    await waitFor(() => expect(selected()?.getAttribute("aria-label")).toBe("Profile"));
    await app.user.click(tabs()[1] as HTMLElement);
    await waitFor(() => expect(app.address()).toBe(`${HOME}/channel/ch_general`));
    expect(tabs()).toHaveLength(5);
  });

  test("a redirect leaves one tab, not two", async () => {
    const app = await open();
    await visit(app, "/settings");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/settings/general`));
    expect(names()).toEqual(["Home", "General"]);
  });

  test("from the list of bases, another view of one opens beside the view it opened with", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((base) => base.title === "Tasks");
    const view = tasks?.views[0];
    if (tasks === undefined || view === undefined) throw new Error("the fake server has no Tasks base");
    tasks.views = [view, { ...view, id: "view_second", name: "Second look" }];
    const app = await open(`${HOME}/bases`, { server });
    const main = within(await screen.findByRole("main"));
    await app.user.click(await main.findByRole("link", { name: "Tasks" }));
    await waitFor(() => expect(names()).toEqual(["Bases", `Tasks · ${view.name}`]));
    // The base's views are in its view switch; the menu opens outside the main region.
    await app.user.click(await main.findByRole("button", { name: /^View: / }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Second look" }));
    await waitFor(() => expect(names()).toEqual(["Bases", `Tasks · ${view.name}`, "Tasks · Second look"]));
    // The list's link again: the base opens with its first view, which has its tab.
    await visit(app, `/bases/${tasks.id}`);
    await waitFor(() => expect(selected()?.title).toBe(`Tasks · ${view.name}`));
    expect(tabs()).toHaveLength(3);
  });

  test("with every tab taken, opening a base or the settings again closes none", async () => {
    const app = await open();
    await waitFor(() => expect(names()).toEqual(["Home"]));
    const base = app.server.bases.bases[0];
    if (base === undefined) throw new Error("the fake server has no base");
    const places = ["issues", "wiki", "files", "calendar", "sectors", "bases", "channel/ch_general"];
    for (const place of [...places, "channel/ch_print", "settings/members", "settings", `bases/${base.id}`])
      await visit(app, `/${place}`);
    await waitFor(() => expect(app.address()).toContain("view="));
    await waitFor(() => expect(tabs()).toHaveLength(12));
    const before = names();
    expect(before[0]).toBe("Home");
    await visit(app, "/issues");
    await visit(app, `/bases/${base.id}`);
    await waitFor(() => expect(app.address()).toContain("view="));
    await waitFor(() => expect(names()).toEqual(before));
    await visit(app, "/settings");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/settings/general`));
    await waitFor(() => expect(names()).toEqual(before));
  });

  test("with every tab taken, leaving a base before it opened closes none and adds none", async () => {
    const app = await open();
    await waitFor(() => expect(names()).toEqual(["Home"]));
    const tasks = app.server.bases.bases.find((base) => base.title === "Tasks");
    if (tasks === undefined) throw new Error("the fake server has no Tasks base");
    const places = ["issues", "wiki", "files", "calendar", "sectors", "bases", "channel/ch_general"];
    for (const place of [...places, "channel/ch_print", "settings/members", "settings", `bases/${tasks.id}`])
      await visit(app, `/${place}`);
    await waitFor(() => expect(app.address()).toContain("view="));
    await waitFor(() => expect(tabs()).toHaveLength(12));
    const before = names();
    const stored = app.runtime.store.getItem(STORAGE_KEYS.tabs);
    expect(before[0]).toBe("Home");
    app.unmount();
    const late = app.server.delay("getBase");
    const again = await open(`${HOME}/bases`, { server: app.server, store: app.runtime.store });
    await again.user.click(
      await within(await screen.findByRole("main")).findByRole("link", { name: "Tasks" }),
    );
    await waitFor(() => expect(again.address()).toBe(`${HOME}/bases/${tasks.id}`));
    await waitFor(() => expect(selected()?.title).toBeUndefined());
    // With no tab open yet, the strip is still one stop for the keyboard.
    expect(tabs().filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
    await again.user.click(within(screen.getByRole("tablist", { name: "Open tabs" })).getByTitle("Issues"));
    await waitFor(() => expect(selected()?.title).toBe("Issues"));
    await act(async () => late.release());
    await waitFor(() => expect(names()).toEqual(before));
    expect(again.address()).toBe(`${HOME}/issues`);
    expect(again.runtime.store.getItem(STORAGE_KEYS.tabs)).toBe(stored);
  });

  test("a base that did not open has no tab, and the place opened after it takes no other's", async () => {
    const server = newServer();
    const [base, empty] = server.bases.bases;
    if (base === undefined || empty === undefined) throw new Error("the fake server has no two bases");
    empty.views = [];
    const app = await open(HOME, { server });
    const late = server.delay("getBase");
    await visit(app, `/bases/${base.id}`);
    await visit(app, "/issues");
    await waitFor(() => expect(names()).toEqual(["Home", "Issues"]));
    await act(async () => app.runtime.router.history.back());
    await waitFor(() => expect(app.address()).toBe(`${HOME}/bases/${base.id}`));
    await waitFor(() => expect(selected()?.title).toBeUndefined());
    // Wiki takes the place of Issues in the history, not its tab.
    await visit(app, "/wiki");
    await waitFor(() => expect(names()).toEqual(["Home", "Issues", "Wiki"]));
    await act(async () => late.release());
    await visit(app, `/bases/${empty.id}`);
    await screen.findByText("This base has no table to show.");
    expect(names()).toEqual(["Home", "Issues", "Wiki"]);
  });

  test("with every tab taken, an address of the settings that leads to another section closes none", async () => {
    const app = await open();
    const places = ["issues", "wiki", "files", "calendar", "sectors", "bases", "channel/ch_general"];
    for (const place of [...places, "channel/ch_print", "settings/data-sources", "settings", "approvals"])
      await visit(app, `/${place}`);
    await waitFor(() => expect(tabs()).toHaveLength(12));
    const before = names();
    expect(before[0]).toBe("Home");
    await visit(app, "/settings/no-such-section");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/settings/general`));
    expect(names()).toEqual(before);
    await visit(app, "/settings/connectors?mail_error=denied");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/settings/data-sources`));
    expect(names()).toEqual(before);
  });

  test("a wiki page the person lost leaves no name on its tab", async () => {
    const app = await open(`${HOME}/wiki/salaries`, { signedInAs: "usr_jonas" });
    await waitFor(() => expect(names()).toEqual(["Salaries"]));
    await visit(app, "/issues");
    await waitFor(() => expect(names()).toEqual(["Salaries", "Issues"]));
    const page = app.server.wiki.pages.find((each) => each.slug === "salaries");
    if (page === undefined) throw new Error("the fake server has no Salaries page");
    page.access = { kind: "private", userIds: ["usr_ana"], agentIds: [] };
    await act(async () => app.runtime.queryClient.invalidateQueries());
    await waitFor(() => expect(names()).toEqual(["Page", "Issues"]));
  });

  test("they survive a reload, and sign-out takes them", async () => {
    const app = await open();
    await visit(app, "/wiki");
    app.unmount();
    const again = await open(`${HOME}/issues`, { server: app.server, store: app.runtime.store });
    await waitFor(() => expect(names()).toEqual(["Home", "Wiki", "Issues"]));
    await again.user.click(screen.getByRole("button", { name: "Ana Beatriz Souza, account menu" }));
    await again.user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(again.runtime.store.getItem(STORAGE_KEYS.tabs)).toBeNull();
  });

  test("the keyboard moves between them, opens one and closes it, and the neighbour takes the focus", async () => {
    const app = await open();
    await visit(app, "/wiki");
    await visit(app, "/issues");
    await waitFor(() => expect(names()).toEqual(["Home", "Wiki", "Issues"]));
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
    act(() => selected()?.focus());
    await app.user.keyboard("{ArrowRight}");
    expect(document.activeElement === tabs()[0]).toBe(true);
    await app.user.keyboard("{End}{ArrowLeft}");
    expect(document.activeElement === tabs()[1]).toBe(true);
    expect(app.address()).toBe(`${HOME}/issues`);
    await app.user.keyboard(" ");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/wiki`));
    await app.user.keyboard("{Delete}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/issues`));
    expect(names()).toEqual(["Home", "Issues"]);
    await waitFor(() => expect(document.activeElement === tabs()[1]).toBe(true));
  });

  test("closing another tab leaves the screen alone; the last one closes to Home, which stays", async () => {
    const app = await open(`${HOME}/wiki`);
    await visit(app, "/issues");
    await waitFor(() => expect(names()).toEqual(["Wiki", "Issues"]));
    fireEvent(
      tabs()[0] as HTMLElement,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    await waitFor(() => expect(names()).toEqual(["Issues"]));
    expect(app.address()).toBe(`${HOME}/issues`);
    await app.user.click(screen.getByTitle("Close Issues"));
    await waitFor(() => expect(app.address()).toBe(HOME));
    await waitFor(() => expect(names()).toEqual(["Home"]));
    expect(screen.queryByTitle("Close Home") === null).toBe(true);
  });

  test("a channel the person lost, and a thread of it, leave no name on their tabs", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "ch_board",
      workspaceId: WS,
      name: "board-room",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: new Date(0).toISOString(),
      memberIds: ["usr_ana", "usr_iris"],
    });
    server.chat.thread("msg_broot", "usr_ana", {
      title: "Secret pricing",
      channelId: "ch_board",
      channelName: "board-room",
    });
    const app = await open("/workspace/workspace_birchwood/channel/ch_board", {
      server,
      signedInAs: "usr_iris",
    });
    await waitFor(() => expect(names()).toEqual(["board-room"]));
    await visit(app, "/threads/msg_broot");
    await waitFor(() => expect(names()).toEqual(["board-room", "Secret pricing"]));
    await visit(app, "/wiki");
    await waitFor(() => expect(names()).toEqual(["board-room", "Secret pricing", "Wiki"]));
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    await act(async () => server.dropFromChannel("usr_iris", "ch_board"));
    await act(async () => app.runtime.queryClient.invalidateQueries());
    await waitFor(() => expect(names()).toEqual(["Channel", "Thread", "Wiki"]));
  });

  test("each workspace has its own", async () => {
    const app = await open(`${HOME}/wiki`);
    await act(() => app.runtime.router.navigate({ to: "/workspace/workspace_nightshift" as "/" }));
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    expect(names()).toEqual(["Home"]);
    await visit(app, "/issues");
    await waitFor(() => expect(names()).toEqual(["Wiki", "Issues"]));
  });
});

describe("the command palette", () => {
  const field = () => screen.findByRole("combobox", { name: "Search or jump to" });
  const options = () => screen.getAllByRole("option").map((option) => option.textContent);
  const commandK = () =>
    act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "k", ctrlKey: true });
    });
  const palette = async () => {
    await screen.findByRole("heading", { level: 1 });
    await commandK();
    return field();
  };

  test("Ctrl+K opens and closes it; it finds channels, agents and areas, without accents or case", async () => {
    const app = await open();
    const input = await palette();
    await waitFor(() => expect(options()).toContain("Scout"));
    expect(document.activeElement === input).toBe(true);
    await app.user.keyboard("PRÍNT");
    expect(options()).toEqual(["print-queue", "Search everything for “PRÍNT”"]);
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/channel/ch_print`));
    expect(screen.queryByRole("dialog") === null).toBe(true);
    await waitFor(() => expect(document.activeElement?.id).toBe("content"));
    await commandK();
    await field();
    await commandK();
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("the arrows go around the list and the field says which one is chosen", async () => {
    const app = await open();
    const input = await palette();
    await app.user.keyboard("wiki");
    const chosen = () =>
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    expect(chosen()).toBe("Wiki");
    await app.user.keyboard("{ArrowUp}");
    expect(chosen()).toBe("Search everything for “wiki”");
    await app.user.keyboard("{ArrowDown}");
    expect(chosen()).toBe("Wiki");
  });

  test("what is not a place goes to the full search, words and all", async () => {
    const app = await open();
    await palette();
    await app.user.keyboard("kiln schedule");
    expect(screen.getByText("No place or action has that name.")).toBeDefined();
    await app.user.keyboard("{Enter}");
    await screen.findByRole("heading", { level: 1, name: "Search" });
    expect(new URLSearchParams(app.address().split("?")[1]).get("q")).toBe("kiln schedule");
  });

  test("it changes the theme, and Escape gives the focus back", async () => {
    const app = await open();
    // The frame's own header: the sidebar has a "New tab" too, and a card on the page has a header.
    const [header] = await screen.findAllByRole("banner");
    const button = await within(header as HTMLElement).findByRole("button", { name: "New tab" });
    await app.user.click(button);
    await field();
    await app.user.keyboard("dark");
    await app.user.keyboard("{Enter}");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await waitFor(() => expect(document.activeElement === button).toBe(true));
  });

  test("opened from the drawer it takes its place, and closing it does not lose the focus", async () => {
    await setViewportWidth(390);
    const app = await open();
    const toggle = await screen.findByRole("button", { name: "Open navigation" });
    await app.user.click(toggle);
    const drawer = await screen.findByRole("dialog", { name: "Workspace sidebar" });
    await app.user.click(within(drawer).getByRole("button", { name: "Search or jump to" }));
    await field();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Workspace sidebar" }) === null).toBe(true),
    );
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement === toggle).toBe(true));
  });

  test("accent folding matches Ações and Reunião, ranks exact/prefix ahead of fuzzy, and searches open tabs", async () => {
    expect(foldText("Ações de Reunião")).toBe("acoes de reuniao");
    const ranked = rankPaletteItems(
      [
        { id: "fuzzy", label: "Acos" },
        { id: "prefix", label: "Ações urgentes" },
        { id: "exact", label: "Ações" },
        { id: "reuniao", label: "Reunião semanal" },
      ],
      "acoes",
    );
    expect(ranked.map((hit) => hit.item.id)).toEqual(["exact", "prefix", "fuzzy"]);
    expect(
      rankPaletteItems([{ id: "reuniao", label: "Reunião semanal" }], "reuniao").map((h) => h.item.id),
    ).toEqual(["reuniao"]);
    expect(
      rankPaletteItems([{ id: "reuniao", label: "Reunião semanal" }], "reunao").map((h) => h.item.id),
    ).toEqual(["reuniao"]);

    const server = newServer();
    server.state.channels.push(
      {
        id: "ch_acoes",
        workspaceId: WS,
        name: "Ações",
        topic: "",
        isGeneral: false,
        visibility: "public",
        budgetPerMonthUsd: null,
        createdAt: new Date(0).toISOString(),
        memberIds: ["usr_ana"],
      },
      {
        id: "ch_reuniao",
        workspaceId: WS,
        name: "Reunião",
        topic: "",
        isGeneral: false,
        visibility: "public",
        budgetPerMonthUsd: null,
        createdAt: new Date(0).toISOString(),
        memberIds: ["usr_ana"],
      },
    );
    const app = await open(`${HOME}/settings/members`, { server });
    await waitFor(() => expect(names()).toEqual(["Members"]));
    await visit(app, "");
    await waitFor(() => expect(names()).toEqual(["Members", "Home"]));

    await palette();
    await waitFor(() => expect(options()).toContain("Ações"));
    await app.user.keyboard("acoes");
    expect(options()[0]).toBe("Ações");

    const input = await field();
    await app.user.clear(input);
    await app.user.keyboard("reuniao");
    expect(options()[0]).toBe("Reunião");

    await app.user.clear(input);
    await app.user.keyboard("reunao");
    expect(options()[0]).toBe("Reunião");

    // Open tabs from TabStore are searchable and jump directly to the open tab.
    await app.user.clear(input);
    await app.user.keyboard("membrs");
    expect(options()[0]).toBe("Members");
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/settings/members`));
  });

  test("resolves open base and base view tab titles from getBase after reload and matches view names fuzzily", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((base) => base.title === "Tasks");
    const firstView = tasks?.views[0];
    if (tasks === undefined || firstView === undefined) throw new Error("the fake server has no Tasks base");
    tasks.views = [firstView, { ...firstView, id: "view_second", name: "Second look" }];

    const store = memoryStore();
    store.setItem(
      STORAGE_KEYS.tabs,
      JSON.stringify({
        owner: "usr_ana",
        workspaces: {
          [WS]: [
            {
              routeId: "base",
              params: { workspaceId: WS, baseId: tasks.id },
              search: { view: "view_second" },
            },
            { routeId: "home", params: { workspaceId: WS }, search: {} },
          ],
        },
      }),
    );

    const app = await open(HOME, { server, store });
    const input = await palette();
    await waitFor(() => expect(options()).toContain("Tasks · Second look"));
    await app.user.keyboard("secnd");
    expect(options()[0]).toBe("Tasks · Second look");
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/bases/${tasks.id}?view=view_second`));
    expect(input.isConnected).toBe(false);
  });
});

describe("Ctrl+B", () => {
  const press = (target: Element, key = "b") => {
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  };

  test("collapses and expands the list with Mod+B and Mod+\\", async () => {
    await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(list() === null).toBe(false);
    press(document.body, "b");
    expect(list() === null).toBe(true);
    press(document.body, "b");
    expect(list() === null).toBe(false);
    press(document.body, "\\");
    expect(list() === null).toBe(true);
    press(document.body, "\\");
    expect(list() === null).toBe(false);
  });

  test("is left to whoever writes: a field, a rich text, .milkdown, or a key someone already took", async () => {
    await open(`${HOME}/channel/ch_general`);
    const composer = await screen.findByRole("textbox", { name: /general/ });
    composer.focus();
    press(composer);
    expect(list() === null).toBe(false);

    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const bold = document.createElement("b");
    editor.append(bold);

    const milkdown = document.createElement("div");
    milkdown.className = "milkdown";
    const prose = document.createElement("div");
    prose.setAttribute("tabindex", "0");
    milkdown.append(prose);

    const taken = document.createElement("div");
    taken.addEventListener("keydown", (event) => event.preventDefault());
    document.body.append(editor, milkdown, taken);
    composer.blur();

    expect(press(bold).defaultPrevented).toBe(false);
    prose.focus();
    expect(press(prose).defaultPrevented).toBe(false);
    prose.blur();
    press(taken);
    expect(list() === null).toBe(false);
    editor.remove();
    milkdown.remove();
    taken.remove();
  });
});

describe("global navigation chords and shortcuts dialog", () => {
  const sendKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  };

  test("g h, g c, g w, g f, and g a jump to the workspace routes", async () => {
    const app = await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    await screen.findByRole("link", { name: /general/ });

    sendKey(document.body, "g");
    sendKey(document.body, "h");
    await waitFor(() => expect(app.address()).toBe(HOME));

    sendKey(document.body, "g");
    sendKey(document.body, "c");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/channel/ch_general`));

    sendKey(document.body, "g");
    sendKey(document.body, "w");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/wiki`));

    sendKey(document.body, "g");
    sendKey(document.body, "f");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/files`));

    sendKey(document.body, "g");
    sendKey(document.body, "a");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/assignments`));
  });

  test("? opens the accessible shortcuts dialog with chord badges, Escape closes it and restores focus", async () => {
    const app = await open();
    const button = await screen.findByRole("button", { name: "Hide navigation" });
    act(() => button.focus());

    sendKey(button, "?", { shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(dialog).getByText("Go to")).toBeDefined();
    expect(within(dialog).getByText("Chat")).toBeDefined();
    expect(within(dialog).getAllByText("then").length).toBeGreaterThanOrEqual(5);
    const kbds = Array.from(dialog.querySelectorAll("kbd")).map((el) => el.textContent);
    expect(kbds).toContain("g");
    expect(kbds).toContain("c");
    expect(kbds).toContain("?");

    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
    await waitFor(() => expect(document.activeElement === button).toBe(true));
  });

  test("pre-dispatch guard passes g, ?, and Mod+B untouched inside inputs, editors, xterm, modals, and defaultPrevented targets", async () => {
    const app = await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });

    const fixtures: { name: string; mount: () => { root: HTMLElement; target: HTMLElement } }[] = [
      {
        name: "<input>",
        mount: () => {
          const input = document.createElement("input");
          return { root: input, target: input };
        },
      },
      {
        name: "<textarea>",
        mount: () => {
          const textarea = document.createElement("textarea");
          return { root: textarea, target: textarea };
        },
      },
      {
        name: "<select>",
        mount: () => {
          const select = document.createElement("select");
          return { root: select, target: select };
        },
      },
      {
        name: "[contenteditable]",
        mount: () => {
          const root = document.createElement("div");
          root.setAttribute("contenteditable", "true");
          const child = document.createElement("span");
          root.append(child);
          return { root, target: child };
        },
      },
      {
        name: ".cm-editor",
        mount: () => {
          const root = document.createElement("div");
          root.className = "cm-editor";
          const content = document.createElement("div");
          content.className = "cm-content";
          content.tabIndex = 0;
          root.append(content);
          return { root, target: content };
        },
      },
      {
        name: ".milkdown",
        mount: () => {
          const root = document.createElement("div");
          root.className = "milkdown";
          const prose = document.createElement("div");
          prose.className = "ProseMirror";
          prose.tabIndex = 0;
          root.append(prose);
          return { root, target: prose };
        },
      },
      {
        name: ".xterm",
        mount: () => {
          const root = document.createElement("div");
          root.className = "xterm";
          const screenEl = document.createElement("div");
          screenEl.className = "xterm-screen";
          screenEl.tabIndex = 0;
          root.append(screenEl);
          return { root, target: screenEl };
        },
      },
      {
        name: "open modal dialog",
        mount: () => {
          const dialog = document.createElement("div");
          dialog.setAttribute("role", "dialog");
          const inner = document.createElement("button");
          dialog.append(inner);
          return { root: dialog, target: inner };
        },
      },
      {
        name: "open menu",
        mount: () => {
          const menu = document.createElement("div");
          menu.setAttribute("role", "menu");
          const item = document.createElement("button");
          menu.append(item);
          return { root: menu, target: item };
        },
      },
    ];

    for (const { name, mount } of fixtures) {
      const { root, target } = mount();
      document.body.append(root);
      target.focus();

      // First chord key `g` MUST NOT be prevented (swallowed) before dispatch.
      const gEvent = sendKey(target, "g");
      expect(gEvent.defaultPrevented, `${name}: first chord key g`).toBe(false);
      const hEvent = sendKey(target, "h");
      expect(hEvent.defaultPrevented, `${name}: second chord key h`).toBe(false);
      expect(app.address(), `${name}: g h must not navigate`).toBe(`${HOME}/wiki`);

      // `?` MUST NOT open the shortcuts dialog or prevent default.
      const qEvent = sendKey(target, "?", { shiftKey: true });
      expect(qEvent.defaultPrevented, `${name}: ?`).toBe(false);
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }), `${name}: no dialog`).toBeNull();

      // `Mod+B` MUST NOT be prevented or collapse the sidebar.
      const bEvent = sendKey(target, "b", { ctrlKey: true });
      expect(bEvent.defaultPrevented, `${name}: Mod+B`).toBe(false);
      expect(list() === null, `${name}: sidebar unchanged`).toBe(false);

      target.blur();
      root.remove();
    }

    // defaultPrevented passthrough: a handler that already handled g or ? stops frame shortcuts.
    const taken = document.createElement("div");
    taken.tabIndex = 0;
    taken.addEventListener("keydown", (event) => event.preventDefault());
    document.body.append(taken);
    taken.focus();
    sendKey(taken, "g");
    sendKey(taken, "h");
    sendKey(taken, "?", { shiftKey: true });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(app.address()).toBe(`${HOME}/wiki`);
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
    taken.remove();
  });

  test("? defers to a later window keydown listener that calls preventDefault, and opens otherwise", async () => {
    await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });

    let viewHandled = 0;
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.key === "?" && !event.defaultPrevented) {
        event.preventDefault();
        viewHandled += 1;
      }
    };
    window.addEventListener("keydown", onWindowKey);
    try {
      sendKey(document.body, "?", { shiftKey: true });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(viewHandled).toBe(1);
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }

    sendKey(document.body, "?", { shiftKey: true });
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeDefined();
  });

  test("a prevented or stopped intervening key clears pending chord progress (g -> x -> h does not navigate)", async () => {
    const app = await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });

    const taken = document.createElement("div");
    taken.tabIndex = 0;
    taken.addEventListener("keydown", (event) => {
      if (event.key === "x") event.preventDefault();
      if (event.key === "z") {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    document.body.append(taken);
    taken.focus();
    try {
      sendKey(taken, "g");
      const xEvent = sendKey(taken, "x");
      expect(xEvent.defaultPrevented).toBe(true);
      sendKey(taken, "h");
      expect(app.address()).toBe(`${HOME}/wiki`);

      // Also when the target stops propagation so the event never reaches document/window bubble.
      sendKey(taken, "g");
      const zEvent = sendKey(taken, "z");
      expect(zEvent.defaultPrevented).toBe(true);
      sendKey(taken, "h");
      expect(app.address()).toBe(`${HOME}/wiki`);

      // Normal g -> h still works right after.
      sendKey(taken, "g");
      sendKey(taken, "h");
      await waitFor(() => expect(app.address()).toBe(HOME));
    } finally {
      taken.remove();
    }
  });

  test("open modal/dialog overlays inside an open shadow root block g, Mod+B, and ?", async () => {
    const app = await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });

    const cases = [
      {
        name: "shadow <dialog open>",
        make: () => {
          const dialog = document.createElement("dialog");
          dialog.setAttribute("open", "");
          return dialog;
        },
      },
      {
        name: 'shadow [role="dialog"]',
        make: () => {
          const dialog = document.createElement("div");
          dialog.setAttribute("role", "dialog");
          return dialog;
        },
      },
      {
        name: 'shadow [aria-modal="true"]',
        make: () => {
          const dialog = document.createElement("div");
          dialog.setAttribute("aria-modal", "true");
          return dialog;
        },
      },
    ];

    for (const { name, make } of cases) {
      const host = document.createElement("div");
      const shadow = host.attachShadow({ mode: "open" });
      const overlay = make();
      const button = document.createElement("button");
      overlay.append(button);
      shadow.append(overlay);
      document.body.append(host);
      button.focus();

      try {
        const gEvent = sendKey(button, "g", { composed: true });
        expect(gEvent.defaultPrevented, `${name}: g`).toBe(false);
        const hEvent = sendKey(button, "h", { composed: true });
        expect(hEvent.defaultPrevented, `${name}: h`).toBe(false);
        expect(app.address(), `${name}: g h blocked`).toBe(`${HOME}/wiki`);

        const bEvent = sendKey(button, "b", { ctrlKey: true, composed: true });
        expect(bEvent.defaultPrevented, `${name}: Mod+B`).toBe(false);
        expect(list() === null, `${name}: sidebar unchanged`).toBe(false);

        const qEvent = sendKey(button, "?", { shiftKey: true, composed: true });
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(qEvent.defaultPrevented, `${name}: ?`).toBe(false);
        expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }), `${name}: no dialog`).toBeNull();
      } finally {
        button.blur();
        host.remove();
      }
    }
  });

  test("slotted light-DOM controls inside a shadow dialog or shadow text surface block g, Mod+B, and deferred ?", async () => {
    const app = await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });

    // happy-dom does not compute Element.assignedSlot; attach the slot link when absent.
    const assignSlot = (el: Element, slot: HTMLSlotElement) => {
      if (el.assignedSlot !== slot)
        Object.defineProperty(el, "assignedSlot", { value: slot, configurable: true });
    };

    // Direct slotted button and nested light-DOM wrapper inside shadow <dialog><slot></slot></dialog>.
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const dialog = document.createElement("dialog");
    const dialogSlot = document.createElement("slot");
    dialog.append(dialogSlot);
    shadow.append(dialog);
    const directBtn = document.createElement("button");
    const wrap = document.createElement("div");
    const nestedBtn = document.createElement("button");
    wrap.append(nestedBtn);
    const outsideBtn = document.createElement("button");
    host.append(directBtn, wrap);
    assignSlot(directBtn, dialogSlot);
    assignSlot(wrap, dialogSlot);
    document.body.append(host, outsideBtn);

    // Sol R2 repro: external button focused; window keydown opens shadow dialog & focuses slotted button.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "?") return;
      dialog.setAttribute("open", "");
      directBtn.focus();
    };
    window.addEventListener("keydown", onKey);
    try {
      outsideBtn.focus();
      sendKey(outsideBtn, "?", { shiftKey: true });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();

      for (const target of [directBtn, nestedBtn]) {
        target.focus();
        expect(sendKey(target, "g", { composed: true }).defaultPrevented).toBe(false);
        expect(sendKey(target, "h", { composed: true }).defaultPrevented).toBe(false);
        expect(app.address()).toBe(`${HOME}/wiki`);
        expect(sendKey(target, "b", { ctrlKey: true, composed: true }).defaultPrevented).toBe(false);
        expect(list() === null).toBe(false);
      }
    } finally {
      window.removeEventListener("keydown", onKey);
      host.remove();
      outsideBtn.remove();
    }

    // Slotted light-DOM content inside a shadow editor surface and slotted <input> block via isTextSurface.
    const editorHost = document.createElement("div");
    const editorShadow = editorHost.attachShadow({ mode: "open" });
    const milkdown = document.createElement("div");
    milkdown.className = "milkdown";
    const editorSlot = document.createElement("slot");
    milkdown.append(editorSlot);
    editorShadow.append(milkdown);
    const slottedNode = document.createElement("div");
    slottedNode.tabIndex = 0;
    const slottedInput = document.createElement("input");
    editorHost.append(slottedNode, slottedInput);
    assignSlot(slottedNode, editorSlot);
    assignSlot(slottedInput, editorSlot);
    document.body.append(editorHost);
    try {
      for (const target of [slottedNode, slottedInput]) {
        target.focus();
        expect(sendKey(target, "g", { composed: true }).defaultPrevented).toBe(false);
        expect(sendKey(target, "h", { composed: true }).defaultPrevented).toBe(false);
        expect(app.address()).toBe(`${HOME}/wiki`);
      }
    } finally {
      slottedInput.blur();
      editorHost.remove();
    }
  });
});

describe("Personalize", () => {
  const panel = async (app: App) => {
    await app.user.click(await screen.findByRole("button", { name: "Personalize" }));
    return screen.findByRole("dialog", { name: "Personalize" });
  };
  const root = document.documentElement;

  test("every choice applies at once, is kept, and the default is no attribute", async () => {
    const app = await open();
    const look = await panel(app);
    for (const name of ["Violet", "Tactile", "Smooth", "Initials", "Round"])
      await app.user.click(within(look).getByRole("radio", { name }));
    await app.user.click(within(look).getByRole("switch", { name: "Animation" }));
    await app.user.click(within(look).getByRole("switch", { name: "Eyes follow the pointer" }));
    const attributes = () =>
      ["accent", "depth", "grain", "shape", "motion"].map((name) => root.getAttribute(`data-${name}`));
    expect(attributes()).toEqual(["violet", "rich", "off", "round", "off"]);
    expect(document.querySelector(".at-work .vr-sigil--letters") === null).toBe(false);
    expect(readAppearance(app.runtime.store)).toEqual({
      theme: "system",
      accent: "violet",
      depth: "rich",
      grain: "off",
      faces: "initials",
      shape: "round",
      followCursor: "off",
      motion: "off",
    });
    for (const name of ["Neutral", "Subtle", "By kind"])
      await app.user.click(within(look).getByRole("radio", { name }));
    expect(attributes()).toEqual([null, null, "off", null, "off"]);
  });

  test("the theme here and in the account menu is the same one", async () => {
    const app = await open();
    await app.user.click(within(await panel(app)).getByRole("radio", { name: "Dark" }));
    await app.user.keyboard("{Escape}");
    await app.user.click(screen.getByRole("button", { name: "Ana Beatriz Souza, account menu" }));
    const dark = await screen.findByRole("menuitemradio", { name: "Dark" });
    expect(dark.getAttribute("aria-checked")).toBe("true");
  });

  test("a stored value that is not a choice falls back alone", () => {
    const store = memoryStore();
    store.setItem(STORAGE_KEYS.appearance, '{"accent":"neon","grain":"off"}');
    expect(readAppearance(store)).toMatchObject({ accent: "mono", grain: "off", depth: "subtle" });
  });

  test("before React runs, the page already has the attributes the app will set", async () => {
    const html = await Bun.file(new URL("../../index.html", import.meta.url)).text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(script).not.toBe("");
    const early = ["theme", "accent", "depth", "grain"] as const;
    const painted = () => early.map((name) => root.getAttribute(`data-${name}`));
    for (let turn = 0; turn < 4; turn++) {
      const chosen = Object.fromEntries(
        early.map((name) => [name, APPEARANCE[name][turn % APPEARANCE[name].length]]),
      );
      const { theme, ...rest } = chosen;
      localStorage.setItem(STORAGE_KEYS.theme, JSON.stringify(theme));
      localStorage.setItem(STORAGE_KEYS.appearance, JSON.stringify(rest));
      for (const name of early) root.removeAttribute(`data-${name}`);
      new Function(script)();
      const before = painted();
      for (const name of early) root.removeAttribute(`data-${name}`);
      const app = await open(HOME, { store: localStorage });
      expect(before).toEqual(painted());
      app.unmount();
    }
    localStorage.setItem(STORAGE_KEYS.appearance, "not json");
    expect(() => new Function(script)()).not.toThrow();
  });
});

describe("the run panel", () => {
  const RUN = { agentId: "agt_tally", runId: "run_kiln", threadId: null, channelId: "ch_general" };
  const serverWithRun = (initiatedBy: string | null = "usr_iris") => {
    const server = newServer();
    for (const id of ["agt_scout", "agt_ledger"]) server.setAgentBusy(id, false);
    server.chat.startRun({ workspaceId: WS, ...RUN, initiatedBy });
    return server;
  };
  const working = () => screen.findByRole("button", { name: /1 run$/ });
  const openPanel = async (app: App) => {
    await app.user.click(await working());
    return screen.findByRole("dialog", { name: "Run" });
  };
  const emit = (app: App, event: Record<string, unknown>) =>
    act(async () => app.server.emit(WS, { ...RUN, ...event } as never, "ch_general"));

  test("follows a run from any screen: its steps, what each tool answers and its plan", async () => {
    const server = serverWithRun();
    const app = await open(`${HOME}/wiki`, { server });
    const panel = await openPanel(app);
    await within(panel).findByText("Tally is thinking…");
    expect(within(panel).queryByRole("heading", { name: /^Plan/ }) === null).toBe(true);
    await emit(app, { type: "run.tool_call", toolUseId: "tu_1", tool: "search", detail: "kiln" });
    const step = await within(panel).findByRole("button", { name: /search/ });
    await app.user.click(step);
    await emit(app, { type: "run.tool_result", toolUseId: "tu_1", text: "Cone 6, Tuesdays" });
    expect(await within(panel).findByText("Cone 6, Tuesdays")).toBeDefined();
    await emit(app, {
      type: "run.tool_call",
      toolUseId: "tu_2",
      tool: "update_plan",
      input: {
        steps: [
          { text: "Read the schedule", status: "done" },
          { text: "Write the notice", status: "in_progress" },
        ],
      },
    });
    expect(await within(panel).findByText("Write the notice")).toBeDefined();
    expect(within(panel).getByText("1 of 2")).toBeDefined();
  });

  test("whoever asked for the run stops it; someone else who only reads it cannot", async () => {
    const server = serverWithRun("usr_iris");
    const reader = await open(`${HOME}/wiki`, { server, signedInAs: "usr_tomas" });
    const seen = await openPanel(reader);
    await within(seen).findByText("Tally is thinking…");
    expect(within(seen).queryByRole("button", { name: "Stop" }) === null).toBe(true);
    reader.unmount();
    const asker = await open(`${HOME}/wiki`, { server, signedInAs: "usr_iris" });
    const panel = await openPanel(asker);
    await asker.user.click(await within(panel).findByRole("button", { name: "Stop" }));
    await asker.user.click(await screen.findByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Stop" }) === null).toBe(true));
    expect(await within(panel).findByText("Stopped")).toBeDefined();
  });

  test("a run that ended while the person was confirming says so and shows how it ended", async () => {
    const server = serverWithRun("usr_ana");
    const app = await open(`${HOME}/wiki`, { server });
    const panel = await openPanel(app);
    await app.user.click(await within(panel).findByRole("button", { name: "Stop" }));
    server.chat.endRun("run_kiln");
    await app.user.click(await screen.findByRole("button", { name: "Stop the run" }));
    expect(await screen.findByText("That run had already finished.")).toBeDefined();
    expect(await within(panel).findByText("Done")).toBeDefined();
    expect(within(panel).queryByRole("button", { name: "Stop" }) === null).toBe(true);
  });

  test("a run that starts in a channel never opened here shows up without a reload", async () => {
    const every = spyOn(globalThis, "setInterval");
    try {
      const server = newServer();
      for (const id of ["agt_scout", "agt_ledger"]) server.setAgentBusy(id, false);
      const app = await open(HOME, { server });
      await screen.findByText("No run is going right now.", { selector: ".at-work p" });
      // Nothing else is on its way that would read the list again.
      await screen.findByRole("link", { name: "print-queue" });
      await waitFor(() => expect(app.runtime.queryClient.isFetching()).toBe(0));
      const asked = () => server.calls.filter((call) => call.method === "listActiveRuns").length;
      const before = asked();
      // The server tells only who follows the channel: no event reaches this page.
      server.chat.startRun({ workspaceId: WS, ...RUN, channelId: "ch_print", initiatedBy: "usr_iris" });
      await act(async () => new Promise((done) => setTimeout(done, 50)));
      expect(asked()).toBe(before);
      await act(async () => {
        for (const [tick, ms] of every.mock.calls) if (ms === 15_000) (tick as () => void)();
      });
      await working();
    } finally {
      every.mockRestore();
    }
  });

  test.each(["live", "ended", "refused"] as const)(
    "losing the private channel of a run closes its panel and forgets it: %s",
    async (how) => {
      const server = newServer();
      for (const id of ["agt_scout", "agt_ledger"]) server.setAgentBusy(id, false);
      const general = server.state.channels.find((channel) => channel.id === "ch_general");
      if (general === undefined) throw new Error("the fake server has no general channel");
      const board = { ...general, id: "ch_board", name: "board-room", isGeneral: false };
      board.visibility = "private";
      server.state.channels.push(board);
      const run = { ...RUN, channelId: "ch_board" };
      server.chat.startRun({ workspaceId: WS, ...run, initiatedBy: "usr_iris" });
      const stored = server.chat.runs.find((each) => each.run.id === RUN.runId);
      if (stored === undefined) throw new Error("the run did not start");
      stored.run = { ...stored.run, what: "Draft the secret plan" };
      const app = await open(`${HOME}/wiki`, { server, signedInAs: "usr_iris" });
      const panel = await openPanel(app);
      await within(panel).findByRole("heading", { name: "Draft the secret plan" });
      if (how === "ended") {
        server.chat.endRun(RUN.runId);
        await act(async () =>
          server.emit(WS, { type: "run.completed", ...run, messageId: null }, "ch_board"),
        );
        await within(panel).findByText("Done");
      }
      board.memberIds = ["usr_ana"];
      if (how === "refused") await act(async () => app.runtime.queryClient.invalidateQueries());
      else await act(async () => server.dropFromChannel("usr_iris", "ch_board"));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Run" }) === null).toBe(true));
      const cached = app.runtime.queryClient.getQueryCache().findAll();
      expect(JSON.stringify(cached.map((query) => query.state.data ?? null))).not.toContain("secret plan");
    },
  );

  test("the memories are the ones of this run, and without any there is no section", async () => {
    const server = serverWithRun();
    const { memories } = server.agentAccess;
    const note = memories[0];
    if (note === undefined) throw new Error("the fake server has no memories");
    const app = await open(`${HOME}/wiki`, { server });
    const panel = await openPanel(app);
    await within(panel).findByText("Tally is thinking…");
    expect(within(panel).queryByRole("heading", { name: "Memories saved in this run" }) === null).toBe(true);
    app.unmount();
    memories.push({
      ...note,
      id: "mem_kiln",
      agentId: "agt_tally",
      text: "The kiln rests on Mondays.",
      origin: { at: note.createdAt, by: null, channel: "#general", name: null, runId: "run_kiln" },
    });
    memories.push({ ...note, id: "mem_other", agentId: "agt_tally", text: "Something else." });
    const again = await open(`${HOME}/wiki`, { server });
    const next = await openPanel(again);
    expect(await within(next).findByText("The kiln rests on Mondays.")).toBeDefined();
    expect(within(next).queryByText("Something else.") === null).toBe(true);
  });

  test("Escape and the close button close it and give the focus back; another workspace closes it too", async () => {
    const app = await open(`${HOME}/wiki`, { server: serverWithRun() });
    const button = await working();
    const panel = await openPanel(app);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(panel.contains(document.activeElement)).toBe(true);
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(document.activeElement === button).toBe(true);
    await app.user.click(within(await openPanel(app)).getByRole("button", { name: "Close the run" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await openPanel(app);
    await act(() => app.runtime.router.navigate({ to: "/workspace/workspace_nightshift" as "/" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Run" }) === null).toBe(true));
    // It was closed, not only out of sight: coming back does not bring it again.
    await visit(app, "/wiki");
    await working();
    expect(screen.queryByRole("dialog", { name: "Run" }) === null).toBe(true);
  });

  test("closed after the last run ended, it leaves the focus on the screen", async () => {
    const server = serverWithRun();
    const app = await open(`${HOME}/wiki`, { server });
    const panel = await openPanel(app);
    await within(panel).findByText("Tally is thinking…");
    server.chat.endRun("run_kiln");
    await emit(app, { type: "run.completed", messageId: null });
    await waitFor(() => expect(screen.queryByRole("button", { name: /\d+ runs?$/ }) === null).toBe(true));
    await app.user.click(within(panel).getByRole("button", { name: "Close the run" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("content"));
  });

  test("one press changes to another run, and a failed read of the live steps can be retried", async () => {
    const server = serverWithRun();
    server.chat.startRun({
      ...RUN,
      workspaceId: WS,
      runId: "run_books",
      agentId: "agt_ledger",
      initiatedBy: null,
    });
    server.force("listChannelActiveRuns", { kind: "error", status: 403, code: "forbidden" }, 9);
    const app = await open(`${HOME}/wiki`, { server });
    await app.user.click(await screen.findByRole("button", { name: /2 runs$/ }));
    const panel = await screen.findByRole("dialog", { name: "Run" });
    // The agents of the panel are the ones at work, and one press changes to another.
    await app.user.click(await within(panel).findByRole("button", { name: "Ledger" }));
    expect(await within(panel).findByRole("heading", { name: "Ledger" })).toBeDefined();
    const failed = await within(panel).findByRole("alert");
    server.unforce("listChannelActiveRuns");
    await app.user.click(within(failed).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(failed.isConnected).toBe(false));
  });
});

describe("what waits on the person", () => {
  test("is listed with who asked, leads to where it is answered and is read on the way", async () => {
    const app = await open(`${HOME}/wiki`);
    const band = await screen.findByRole("region", { name: "Waiting on you" });
    const links = within(band).getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    await app.user.click(links[0] as HTMLElement);
    await waitFor(() => expect(app.address()).not.toBe(`${HOME}/wiki`));
    expect(app.server.calls.some((call) => call.method === "markNotificationRead")).toBe(true);
  });

  test("with nothing waiting there is no section", async () => {
    await open("/workspace/workspace_nightshift");
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    await screen.findByRole("region", { name: "Channels" });
    expect(screen.queryByRole("region", { name: "Waiting on you" }) === null).toBe(true);
  });
});
