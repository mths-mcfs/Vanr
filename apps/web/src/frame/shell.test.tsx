// What the shell adds around every screen: the command palette, the column's shortcut, how the
// interface looks, the floating run panel and the top bar's slots for a screen's actions.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, renderApp, setViewportWidth } from "../../test/app.tsx";
import { APPEARANCE, readAppearance } from "../app/theme.tsx";
import { memoryStore, STORAGE_KEYS } from "../platform/storage.ts";
import { CommandPalette, foldText, rankPaletteItems } from "./CommandPalette.tsx";
import { setCommandPaletteLoaderForTest } from "./Frame.tsx";

const WS = "workspace_birchwood";
const HOME = `/workspace/${WS}`;
const open = (path = HOME, options: Partial<Parameters<typeof renderApp>[0]> = {}) =>
  renderApp({ path, signedInAs: "usr_ana", ...options });
const visit = (app: App, path: string) =>
  act(() => app.runtime.router.navigate({ to: `${HOME}${path}` as "/" }));
/** The context column beside the sheet, or null while it is collapsed. */
const list = () => screen.queryByRole("complementary", { name: "Workspace sidebar" });

afterEach(() => setViewportWidth(1024));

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

  const deferPaletteLoad = () => {
    let resolve!: (module: { default: typeof CommandPalette }) => void;
    const promise = new Promise<{ default: typeof CommandPalette }>((done) => {
      resolve = done;
    });
    let calls = 0;
    setCommandPaletteLoaderForTest(() => {
      calls += 1;
      return promise;
    });
    return {
      calls: () => calls,
      resolveNow: () => resolve({ default: CommandPalette }),
      resolve: () => act(async () => resolve({ default: CommandPalette })),
    };
  };

  test("does not mount before the first Mod+K open, then mounts lazily and restores focus on close", async () => {
    const loader = deferPaletteLoad();
    try {
      const app = await open();
      const toggle = await screen.findByRole("button", { name: "Hide navigation" });
      expect(loader.calls()).toBe(0);

      await visit(app, "/wiki");
      await screen.findByRole("heading", { level: 1, name: "Wiki" });
      act(() => toggle.focus());
      expect(loader.calls()).toBe(0);

      await commandK();
      expect(loader.calls()).toBe(1);
      await loader.resolve();
      const input = await field();
      expect(document.activeElement === input).toBe(true);

      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      await waitFor(() => expect(document.activeElement === toggle).toBe(true));

      await commandK();
      await field();
      await app.user.keyboard("PRÍNT");
      await app.user.keyboard("{Enter}");
      await waitFor(() => expect(app.address()).toBe(`${HOME}/channel/ch_print`));
      await waitFor(() => expect(document.activeElement?.id).toBe("content"));
    } finally {
      setCommandPaletteLoaderForTest();
    }
  });

  test("while the first chunk is pending, Mod+K protects the composer and Escape cancels without opening later", async () => {
    const loader = deferPaletteLoad();
    try {
      const app = await open(`${HOME}/channel/ch_general`);
      const composer = await screen.findByRole("textbox", { name: /general/ });
      act(() => composer.focus());
      expect(document.activeElement === composer).toBe(true);

      await commandK();
      const pending = await screen.findByRole("dialog", { name: "Search or jump to" });
      expect(pending.contains(document.activeElement)).toBe(true);
      expect(document.activeElement === composer).toBe(false);

      await app.user.keyboard("wiki{Enter}");
      expect(app.server.calls.filter((call) => call.method === "createChannelMessage")).toHaveLength(0);

      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      await waitFor(() => expect(document.activeElement === composer).toBe(true));

      await loader.resolve();
      expect(screen.queryByRole("dialog") === null).toBe(true);
      expect(document.activeElement === composer).toBe(true);
    } finally {
      setCommandPaletteLoaderForTest();
    }
  });

  test("opened from the drawer and cancelled with Mod+K while pending restores focus to the drawer toggle", async () => {
    const loader = deferPaletteLoad();
    try {
      await setViewportWidth(390);
      const app = await open();
      const toggle = await screen.findByRole("button", { name: "Open navigation" });
      await app.user.click(toggle);
      await screen.findByRole("dialog", { name: "Workspace sidebar" });

      await commandK();
      await screen.findByRole("dialog", { name: "Search or jump to" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Workspace sidebar" }) === null).toBe(true),
      );

      await commandK();
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      await waitFor(() => expect(document.activeElement === toggle).toBe(true));

      await loader.resolve();
      expect(screen.queryByRole("dialog") === null).toBe(true);
      expect(document.activeElement === toggle).toBe(true);
    } finally {
      setCommandPaletteLoaderForTest();
    }
  });

  test("opened from the drawer and cancelled with Mod+K right after the chunk resolves still restores focus to the drawer toggle", async () => {
    const loader = deferPaletteLoad();
    try {
      await setViewportWidth(390);
      const app = await open();
      const toggle = await screen.findByRole("button", { name: "Open navigation" });
      await app.user.click(toggle);
      await screen.findByRole("dialog", { name: "Workspace sidebar" });

      await commandK();
      await screen.findByRole("dialog", { name: "Search or jump to" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Workspace sidebar" }) === null).toBe(true),
      );

      // Resolve the chunk and press Mod+K before the Suspense reveal mounts the real combobox.
      await act(async () => {
        loader.resolveNow();
        await Promise.resolve();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "k", ctrlKey: true });
      });

      expect(screen.queryByRole("dialog") === null).toBe(true);
      expect(screen.queryByRole("combobox", { name: "Search or jump to" }) === null).toBe(true);
      await waitFor(() => expect(document.activeElement === toggle).toBe(true));
    } finally {
      setCommandPaletteLoaderForTest();
    }
  });

  test("resolving the pending chunk hands focus to the combobox without jumping back to the opener", async () => {
    const loader = deferPaletteLoad();
    try {
      const app = await open();
      const toggle = await screen.findByRole("button", { name: "Hide navigation" });
      act(() => toggle.focus());

      await commandK();
      const pending = await screen.findByRole("dialog", { name: "Search or jump to" });
      expect(pending.contains(document.activeElement)).toBe(true);

      let jumpedToOpener = 0;
      const onOpenerFocus = () => {
        jumpedToOpener += 1;
      };
      toggle.addEventListener("focus", onOpenerFocus);
      try {
        await loader.resolve();
        const input = await field();
        expect(document.activeElement === input).toBe(true);
        expect(jumpedToOpener).toBe(0);
      } finally {
        toggle.removeEventListener("focus", onOpenerFocus);
      }

      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      await waitFor(() => expect(document.activeElement === toggle).toBe(true));
    } finally {
      setCommandPaletteLoaderForTest();
    }
  });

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

  test("the top bar's field opens it; it changes the theme, and Escape gives the focus back", async () => {
    const app = await open();
    const button = await screen.findByRole("button", { name: "Search or ask Scout" });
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
    await screen.findByRole("dialog", { name: "Workspace sidebar" });
    await commandK();
    await field();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Workspace sidebar" }) === null).toBe(true),
    );
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement === toggle).toBe(true));
  });

  test("accent folding matches Ações and Reunião and ranks exact/prefix ahead of fuzzy", async () => {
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
    const app = await open(HOME, { server });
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
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/channel/ch_reuniao`));
  });

  test("indexes active visible projects with accent-folded search and navigates to the chosen project", async () => {
    const server = newServer();
    server.work.projects.push({
      id: "prj_operacao",
      workspaceId: WS,
      sectorId: null,
      name: "Operação Gráfica",
      description: "",
      color: "teal",
      icon: null,
      visibility: "workspace",
      position: 2,
      defaultView: "list",
      archivedAt: null,
      createdBy: "usr_ana",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    });
    const app = await open(HOME, { server });
    await palette();
    await waitFor(() => expect(options()).toContain("Spring catalogue"));
    expect(options()).toContain("Q4 roadmap");
    expect(options()).toContain("Operação Gráfica");

    const projectsGroup = screen.getByRole("group", { name: "Projects" });
    expect(within(projectsGroup).getByRole("option", { name: "Spring catalogue" })).toBeDefined();
    expect(within(projectsGroup).getByRole("option", { name: "Operação Gráfica" })).toBeDefined();

    await app.user.keyboard("operacao grafica");
    expect(options()[0]).toBe("Operação Gráfica");
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(app.address()).toBe(`${HOME}/projects/prj_operacao`));
    await waitFor(() => expect(document.activeElement?.id).toBe("content"));
  });

  test("omits archived projects and invisible private projects for non-members", async () => {
    const server = newServer();
    server.work.projects.push({
      id: "prj_archived",
      workspaceId: WS,
      sectorId: null,
      name: "Archived campaign",
      description: "",
      color: "ink",
      icon: null,
      visibility: "workspace",
      position: 3,
      defaultView: "list",
      archivedAt: new Date(0).toISOString(),
      createdBy: "usr_ana",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    });
    // usr_iris is a workspace member who is not a member of private prj_roadmap.
    const app = await open(HOME, { server, signedInAs: "usr_iris" });
    await palette();
    await waitFor(() => expect(options()).toContain("Spring catalogue"));
    expect(options()).not.toContain("Archived campaign");
    expect(options()).not.toContain("Q4 roadmap");

    await app.user.keyboard("roadmap");
    expect(screen.getByText("No place or action has that name.")).toBeDefined();
    expect(options()).not.toContain("Q4 roadmap");

    const input = await field();
    await app.user.clear(input);
    await app.user.keyboard("Archived campaign");
    expect(screen.getByText("No place or action has that name.")).toBeDefined();
    expect(options()).not.toContain("Archived campaign");
  });

  test("hides stale cached projects after revocation while listProjects is revalidating or failing", async () => {
    const server = newServer();
    // Grant usr_iris temporary access to private prj_roadmap so it lands in the query cache.
    server.work.projectMembers.push({
      workspaceId: WS,
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: new Date(0).toISOString(),
    });
    const app = await open(HOME, { server, signedInAs: "usr_iris" });
    await palette();
    await waitFor(() => expect(options()).toContain("Q4 roadmap"));
    expect(options()).toContain("Spring catalogue");

    // Revoke access and hold listProjects: stale Q4 roadmap must vanish immediately while revalidating.
    const index = server.work.projectMembers.findIndex(
      (member) => member.projectId === "prj_roadmap" && member.userId === "usr_iris",
    );
    if (index >= 0) server.work.projectMembers.splice(index, 1);

    const held = server.hold("listProjects");
    await act(async () => {
      server.emit(WS, { type: "project.deleted", projectId: "prj_roadmap" });
    });
    await waitFor(() => expect(options()).not.toContain("Q4 roadmap"));
    expect(screen.queryByRole("group", { name: "Projects" }) === null).toBe(true);

    // If revalidation fails (503), stale cached projects must remain hidden even after fetching settles.
    server.force("listProjects", { kind: "error", status: 503, code: "unavailable" }, 9);
    held.release();
    await act(async () => {
      server.emit(WS, { type: "project.deleted", projectId: "prj_roadmap" });
    });
    await waitFor(() => {
      const queries = app.runtime.queryClient
        .getQueryCache()
        .findAll({ predicate: (query) => query.queryKey[2] === "listProjects" });
      expect(queries.length).toBeGreaterThan(0);
      expect(
        queries.every((query) => query.state.status === "error" && query.state.fetchStatus === "idle"),
      ).toBe(true);
    });
    expect(options()).not.toContain("Q4 roadmap");
    expect(screen.queryByRole("group", { name: "Projects" }) === null).toBe(true);

    // Once listProjects succeeds again, only the still-authorized project reappears.
    server.unforce("listProjects");
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "listProjects",
      });
    });
    await waitFor(() => expect(options()).toContain("Spring catalogue"));
    expect(options()).not.toContain("Q4 roadmap");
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
    // The conversations' column lists the channel g c leads to: by then the frame knows it too.
    const app = await open(`${HOME}/threads`);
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
    expect(within(dialog).getByText("Conversations")).toBeDefined();
    expect(within(dialog).getAllByText("then").length).toBeGreaterThanOrEqual(5);
    const kbds = Array.from(dialog.querySelectorAll("kbd")).map((el) => el.textContent);
    expect(kbds).toContain("g");
    expect(kbds).toContain("c");
    expect(kbds).toContain("?");

    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null).toBe(true),
    );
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
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null,
        `${name}: no dialog`,
      ).toBe(true);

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
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null).toBe(true);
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
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null).toBe(true);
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
        expect(
          screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null,
          `${name}: no dialog`,
        ).toBe(true);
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
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" }) === null).toBe(true);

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
  /** It opens from the settings column, as its "Appearance" item. */
  const panel = async (app: App) => {
    if (!app.address().includes("/settings/")) await visit(app, "/settings/general");
    await app.user.click(await screen.findByRole("button", { name: "Appearance" }));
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
    await app.user.click(within(look).getByRole("switch", { name: "Liquid glass" }));
    const attributes = () =>
      ["accent", "depth", "grain", "shape", "motion", "glass"].map((name) =>
        root.getAttribute(`data-${name}`),
      );
    expect(attributes()).toEqual(["violet", "rich", "off", "round", "off", "off"]);
    expect(document.querySelector(".rail .vr-sigil--letters") === null).toBe(false);
    expect(readAppearance(app.runtime.store)).toEqual({
      theme: "system",
      accent: "violet",
      depth: "rich",
      grain: "off",
      faces: "initials",
      shape: "round",
      followCursor: "off",
      motion: "off",
      glass: "off",
    });
    for (const name of ["Neutral", "Subtle", "By kind"])
      await app.user.click(within(look).getByRole("radio", { name }));
    await app.user.click(within(look).getByRole("switch", { name: "Liquid glass" }));
    expect(attributes()).toEqual([null, null, "off", null, "off", null]);
    expect(readAppearance(app.runtime.store).glass).toBe("on");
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
    store.setItem(STORAGE_KEYS.appearance, '{"accent":"neon","grain":"off","glass":"frosted"}');
    expect(readAppearance(store)).toMatchObject({
      accent: "mono",
      grain: "off",
      depth: "subtle",
      glass: "on",
    });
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
  // The runs going on are listed in the Principal Agent's column, "In progress": one press opens one.
  const inProgress = () => screen.findByRole("region", { name: "In progress" });
  const working = async () => {
    const [first] = await within(await inProgress()).findAllByRole("button");
    if (first === undefined) throw new Error("no run is listed");
    return first;
  };
  const openPanel = async (app: App) => {
    await app.user.click(await working());
    return screen.findByRole("dialog", { name: "Run" });
  };
  const emit = (app: App, event: Record<string, unknown>) =>
    act(async () => app.server.emit(WS, { ...RUN, ...event } as never, "ch_general"));

  test("follows a run from any screen: its steps, what each tool answers and its plan", async () => {
    const server = serverWithRun();
    const app = await open(HOME, { server });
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
    const reader = await open(HOME, { server, signedInAs: "usr_tomas" });
    const seen = await openPanel(reader);
    await within(seen).findByText("Tally is thinking…");
    expect(within(seen).queryByRole("button", { name: "Stop" }) === null).toBe(true);
    reader.unmount();
    const asker = await open(HOME, { server, signedInAs: "usr_iris" });
    const panel = await openPanel(asker);
    await asker.user.click(await within(panel).findByRole("button", { name: "Stop" }));
    await asker.user.click(await screen.findByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Stop" }) === null).toBe(true));
    expect(await within(panel).findByText("Stopped")).toBeDefined();
  });

  test("a run that ended while the person was confirming says so and shows how it ended", async () => {
    const server = serverWithRun("usr_ana");
    const app = await open(HOME, { server });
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
      await screen.findByRole("region", { name: "Conversations" });
      expect(screen.queryByRole("region", { name: "In progress" }) === null).toBe(true);
      // Nothing else is on its way that would read the list again.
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
      const app = await open(HOME, { server, signedInAs: "usr_iris" });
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
    const app = await open(HOME, { server });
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
    const again = await open(HOME, { server });
    const next = await openPanel(again);
    expect(await within(next).findByText("The kiln rests on Mondays.")).toBeDefined();
    expect(within(next).queryByText("Something else.") === null).toBe(true);
  });

  test("Escape and the close button close it and give the focus back; another workspace closes it too", async () => {
    const app = await open(HOME, { server: serverWithRun() });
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
    await visit(app, "");
    await working();
    expect(screen.queryByRole("dialog", { name: "Run" }) === null).toBe(true);
  });

  test("closed after the last run ended, it leaves the focus on the screen", async () => {
    const server = serverWithRun();
    const app = await open(HOME, { server });
    const panel = await openPanel(app);
    await within(panel).findByText("Tally is thinking…");
    server.chat.endRun("run_kiln");
    await emit(app, { type: "run.completed", messageId: null });
    await waitFor(() => expect(screen.queryByRole("region", { name: "In progress" }) === null).toBe(true));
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
    const app = await open(HOME, { server });
    await app.user.click(await working());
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

describe("the top bar", () => {
  test("the bell leads to the inbox, with a dot while something is new", async () => {
    const app = await open(`${HOME}/wiki`);
    const bell = await screen.findByRole("link", { name: "Inbox, something new" });
    await app.user.click(bell);
    await waitFor(() => expect(app.address()).toBe(`${HOME}/notifications`));
  });

  test("Home is one surface with the sheet on Home, and a quiet way back everywhere else", async () => {
    const app = await open(`${HOME}/wiki`);
    const home = await screen.findByRole("link", { name: "Home" });
    expect(home.hasAttribute("data-here")).toBe(false);
    await app.user.click(home);
    await waitFor(() => expect(app.address()).toBe(HOME));
    expect(screen.getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Home" }).hasAttribute("data-here")).toBe(true);
  });
});
