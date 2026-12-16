import { afterEach, describe, expect, test } from "bun:test";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, newTestRuntime, renderApp, setViewportWidth } from "../../test/app.tsx";
import { AppProviders } from "../app/context.tsx";
import { ReservedScreen } from "../app/screens.tsx";
import { STORAGE_KEYS } from "../platform/storage.ts";
import { ROUTE_IDS, ROUTES } from "../routes.ts";

const HOME = "/workspace/workspace_birchwood";
const open = (path = HOME, options: Partial<Parameters<typeof renderApp>[0]> = {}) =>
  renderApp({ path, signedInAs: "usr_ana", ...options });
const rail = () => screen.getByRole("navigation", { name: "Areas" });
/** The context column beside the sheet: only what belongs to the open place. */
const column = () => screen.getByRole("complementary", { name: "Workspace sidebar" });
const findColumn = () => screen.findByRole("complementary", { name: "Workspace sidebar" });
/** The Principal Agent's runs going on now, in its column. */
const inProgress = () => screen.findByRole("region", { name: "In progress" });
const runsListed = () => {
  const region = screen.queryByRole("region", { name: "In progress" });
  return region === null ? 0 : within(region).getAllByRole("button").length;
};
/** Every link of that name in the frame: a count lives on the Decisions place alone. */
const both = (name: string) => screen.findAllByRole("link", { name });
const visit = (app: App, path: string) =>
  act(() => app.runtime.router.navigate({ to: `${HOME}${path}` as "/" }));
const calls = (app: App, method: string) => app.server.calls.filter((call) => call.method === method).length;

afterEach(() => {
  setViewportWidth(1024);
  delete document.documentElement.dataset.vanrDesktop;
  delete document.documentElement.dataset.vanrPlatform;
});

describe("navigation", () => {
  test("the rail leads to the six places, and says which one the open screen is in", async () => {
    await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    const links = within(rail()).getAllByRole("link");
    await waitFor(() =>
      expect(links.map((link) => link.getAttribute("aria-label")?.split(",")[0])).toEqual([
        "Scout",
        "Decisions",
        "Sectors",
        "Conversations",
        "Work",
        "Knowledge",
      ]),
    );
    expect(
      links
        .filter((link) => link.hasAttribute("aria-current"))
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Knowledge"]);
    // Each place says what it opens, by name, in a tooltip; the settings sit at the foot.
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      HOME,
      `${HOME}/decisions`,
      `${HOME}/sectors`,
      `${HOME}/threads`,
      `${HOME}/issues`,
      `${HOME}/wiki`,
    ]);
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      `${HOME}/settings/agent`,
    );
  });

  test("each place's column lists only its own areas, and no area is listed twice", async () => {
    const app = await open();
    const columns: [path: string, head: string, links: string[]][] = [
      ["/decisions", "Decisions", ["/decisions", "/decisions?status=closed", "/approvals", "/proposals"]],
      ["/sectors", "Sectors", ["/processes", "/routines", "/debates"]],
      ["/wiki", "Knowledge", ["/wiki", "/files", "/bases", "/search"]],
    ];
    for (const [path, head, links] of columns) {
      await visit(app, path);
      await waitFor(() => expect(within(column()).getByRole("heading", { level: 2 }).textContent).toBe(head));
      expect(
        [...column().querySelectorAll<HTMLAnchorElement>("a.col__item")].map((link) =>
          link.getAttribute("href")?.replace(HOME, ""),
        ),
      ).toEqual(links);
    }
    await visit(app, "/issues");
    await within(await findColumn()).findByRole("link", { name: /Spring catalogue/ });
    const workHrefs = [...column().querySelectorAll<HTMLAnchorElement>("a.col__item")].map((link) =>
      link.getAttribute("href")?.replace(HOME, ""),
    );
    expect(workHrefs).toEqual([
      "/my-work",
      "/issues",
      "/calendar",
      "/projects/prj_catalogue",
      "/projects/prj_roadmap",
      "/assignments",
    ]);
    expect(new Set(workHrefs).size).toBe(workHrefs.length);
    await visit(app, "/threads");
    await within(await findColumn()).findByRole("link", { name: /general/ });
    const hrefs = within(column())
      .getAllByRole("link")
      .map((link) => link.getAttribute("href")?.replace(HOME, ""));
    expect(hrefs.slice(-2)).toEqual(["/threads", "/desk"]);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    // No list of other areas and no list of what waits: the rail, the bell and the palette lead there.
    expect(within(column()).queryByRole("link", { name: "Wiki" }) === null).toBe(true);
    expect(within(column()).queryByRole("region", { name: "Waiting on you" }) === null).toBe(true);
  });

  test("the settings' column lists the sections the person may open, the agent first", async () => {
    const admin = await open(`${HOME}/settings/general`);
    await within(await findColumn()).findByRole("heading", { level: 2, name: "Settings" });
    const names = within(column())
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(names.slice(0, 4)).toEqual(["Scout", "Providers", "General", "Members"]);
    const hrefs = within(column())
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(hrefs.filter((href) => href === `${HOME}/settings/profile`)).toHaveLength(1);
    expect(within(column()).getByRole("link", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(within(column()).getByRole("button", { name: "Appearance" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    admin.unmount();

    await open(`${HOME}/settings/general`, { signedInAs: "usr_iris" });
    await within(await findColumn()).findByRole("heading", { level: 2, name: "Settings" });
    expect(within(column()).queryByRole("link", { name: "Providers" })).toBeNull();
  });

  test("no screen repeats the column's list inside the content", async () => {
    /** How many of the docked column's destinations each `<nav>` inside the content links to. */
    const repeated = async () => {
      const docked = await waitFor(() => {
        const hrefs = [...column().querySelectorAll<HTMLAnchorElement>("a.col__item")].map((link) =>
          link.getAttribute("href"),
        );
        expect(hrefs.length).toBeGreaterThan(0);
        return new Set(hrefs);
      });
      return [...screen.getByRole("main").querySelectorAll("nav")].map((nav) => {
        const hrefs = [...nav.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
        return new Set(hrefs.filter((href) => docked.has(href))).size;
      });
    };
    const sectionLoaded = async (name: string) => {
      const region = await within(await screen.findByRole("main")).findByRole("region", { name });
      await waitFor(() => expect(region.querySelector(":scope > :not(.vr-visually-hidden)")).not.toBeNull());
    };
    const titled = async () => within(await screen.findByRole("main")).findByRole("heading", { level: 1 });
    const screens: [path: string, as: string, ready: () => Promise<unknown>][] = [
      ["/settings/general", "usr_ana", () => sectionLoaded("General")],
      ["/settings/agent", "usr_ana", () => sectionLoaded("Principal Agent")],
      ["/settings/storage", "usr_ana", () => sectionLoaded("Storage")],
      ["/settings/general", "usr_iris", () => sectionLoaded("General")],
      ["/decisions", "usr_ana", titled],
      ["/sectors", "usr_ana", titled],
      ["/threads", "usr_ana", titled],
      ["/my-work", "usr_ana", titled],
      ["/issues", "usr_ana", titled],
      ["/projects/prj_catalogue", "usr_ana", titled],
      ["/wiki", "usr_ana", titled],
    ];
    const offenders: { path: string; as: string; repeated: number }[] = [];
    for (const [path, as, ready] of screens) {
      const app = await open(`${HOME}${path}`, { signedInAs: as });
      await ready();
      for (const count of await repeated()) if (count >= 2) offenders.push({ path, as, repeated: count });
      app.unmount();
    }
    expect(offenders).toEqual([]);
    // A breadcrumb back to an area the column also lists is one shared destination, not a list.
    await open(`${HOME}/wiki/press-checklist`);
    await waitFor(() => expect(screen.getByRole("main").querySelector("nav")).not.toBeNull());
    expect(await repeated()).toEqual([1]);
  });

  test("the Principal Agent's place lists its conversations, and + starts a new one", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "dm_scout",
      workspaceId: "workspace_birchwood",
      name: "dm-scout",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-14T10:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    server.dms.set("workspace_birchwood", [
      { channelId: "dm_scout", unread: 0, with: { id: "agt_scout", name: "Scout", type: "agent" } },
    ]);
    server.state.messages.push({
      actions: [],
      agentMentionIds: [],
      author: { type: "person", id: "usr_ana" },
      body: "Set up the support sector",
      channelId: "dm_scout",
      clientId: null,
      createdAt: "2026-11-14T10:05:00.000Z",
      editedAt: null,
      id: "msg_support",
      memories: [],
      meta: { spawnsThread: true },
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: null,
      usage: null,
    });
    server.chat.thread("msg_support", "usr_ana", { venue: "dm" });
    const app = await open(`${HOME}/agent/msg_support`, { server });
    const place = await within(rail()).findByRole("link", { name: "Scout" });
    expect(place.getAttribute("href")).toBe(HOME);
    expect(place.hasAttribute("aria-current")).toBe(true);
    const threads = within(column()).getByRole("region", { name: "Conversations" });
    const listed = await within(threads).findByRole("link", { name: "Set up the support sector" });
    expect(listed.getAttribute("href")).toBe(`${HOME}/agent/msg_support`);
    expect(within(column()).queryByRole("region", { name: "Channels" }) === null).toBe(true);
    await app.user.click(within(column()).getByRole("button", { name: "New conversation" }));
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(app.address()).toBe(`${HOME}/agent`);
  });

  test("the agent's page, its skills and its runners are in the settings", async () => {
    const app = await open(`${HOME}/skills`);
    await screen.findByRole("heading", { level: 1, name: "Skills" });
    const settings = () => screen.getByRole("link", { name: "Settings" });
    expect(settings().getAttribute("aria-current")).toBe("page");
    expect(within(rail()).queryAllByRole("link", { current: "page" })).toEqual([]);
    await visit(app, "/agents/agt_scout");
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    expect(settings().getAttribute("aria-current")).toBe("page");
    expect(within(column()).getByRole("link", { name: "Scout" }).getAttribute("aria-current")).toBe("page");
  });

  test("the team's old address and an agent's direct message lead to the Principal Agent's place", async () => {
    const app = await open(`${HOME}/agents`);
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(app.address()).toBe(`${HOME}/agent`);
    await act(() => app.runtime.router.navigate({ to: `${HOME}/agents/new` }));
    await waitFor(() => expect(app.address()).toBe(`${HOME}/agent`));
    await act(() => app.runtime.router.navigate({ to: `${HOME}/dm/agent/agt_tally?thread=msg_root` as "/" }));
    await waitFor(() => expect(app.address()).toBe(`${HOME}/agent/msg_root`));
  });

  test("the Principal Agent's place is not marked as open on the screens of another place", async () => {
    await open(`${HOME}/issues`);
    await screen.findByRole("heading", { level: 1, name: "Issues" });
    expect(within(rail()).getByRole("link", { name: "Scout" }).getAttribute("aria-current") === null).toBe(
      true,
    );
  });

  test("what waits for a decision is counted on its place alone; the inbox is a dot on the bell", async () => {
    await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    const decisions = await both("Decisions, 2 waiting");
    expect(decisions.map((link) => [rail().contains(link), link.textContent])).toEqual([[true, "2"]]);
    expect(screen.getByRole("link", { name: "Inbox, something new" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Conversations, something unread" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Sectors" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Work" })).toBeDefined();
  });

  test("a count that fails to refresh leaves the place, and comes back with the next answer", async () => {
    const app = await open(`${HOME}/wiki`);
    await both("Decisions, 2 waiting");
    app.server.force("getOverview", { kind: "error", status: 200, code: "malformed" });
    await act(async () => {
      app.server.emit("workspace_birchwood", {
        type: "approval.resolved",
        approvalId: "appr_1",
        agentId: "agt_scout",
      });
    });
    await within(rail()).findByRole("link", { name: "Decisions" });
    app.server.unforce("getOverview");
    await act(async () => {
      app.server.emit("workspace_birchwood", {
        type: "approval.resolved",
        approvalId: "appr_1",
        agentId: "agt_scout",
      });
    });
    await both("Decisions, 2 waiting");
  });

  test("every workspace route opens inside the frame, built or not, with its own title", async () => {
    const app = await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    const params: Record<string, string> = {
      workspaceId: "workspace_birchwood",
      section: "general",
      issueSeq: "12",
    };
    for (const id of ROUTE_IDS) {
      if (ROUTES[id].access !== "member") continue;
      const path = ROUTES[id].path.replace(
        /\$([A-Za-z]+)/g,
        (_, name: string) => params[name] ?? `${name}_1`,
      );
      await act(() => app.runtime.router.navigate({ to: path }));
      await waitFor(() => expect(screen.getByRole("main").querySelector("h1"), id).not.toBeNull());
      expect(screen.getByRole("navigation", { name: "Areas" }), id).toBeDefined();
      expect(document.title, id).toMatch(/ \| Birchwood Labs \| Vanr$/);
    }
  });

  test("a route its area has not built says what the area is and that it is not in this build", async () => {
    // Every route of the table is built now, so the screen the router falls back to is rendered alone.
    const { runtime } = newTestRuntime({ path: `${HOME}/debates`, signedInAs: "usr_ana" });
    await act(async () =>
      render(
        <AppProviders runtime={runtime}>
          <ReservedScreen id="debate" />
        </AppProviders>,
      ),
    );
    await screen.findByRole("heading", { level: 1, name: "Debate" });
    expect(
      await screen.findByText("Questions that agents and people argue in rounds until there is a verdict."),
    ).toBeDefined();
    expect(screen.getByText("This area is not part of this build yet.")).toBeDefined();
    expect(screen.queryByText(/soon/i) === null).toBe(true);
  });

  test("the skip link moves focus to the content", async () => {
    const app = await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    await app.user.tab();
    expect(document.activeElement?.textContent).toBe("Skip to content");
    await app.user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  test("shortened addresses lead to the settings section they stand for", async () => {
    const members = await open(`${HOME}/members`);
    await screen.findByRole("heading", { level: 2, name: "Members" });
    expect(members.address()).toBe(`${HOME}/settings/members`);
    members.unmount();
    const settings = await open(`${HOME}/settings`);
    await screen.findByRole("heading", { level: 2, name: "General" });
    expect(settings.address()).toBe(`${HOME}/settings/general`);
    settings.unmount();
    const unknown = await open(`${HOME}/settings/no-such-section`);
    await screen.findByRole("heading", { level: 2, name: "General" });
    expect(unknown.address()).toBe(`${HOME}/settings/general`);
  });

  test("an address outside the route table says so", async () => {
    await open("/workspace/workspace_birchwood/no/such/screen");
    await screen.findByRole("heading", { level: 1, name: "There is nothing at this address" });
  });
});

describe("the workspace menu", () => {
  test("lists the person's workspaces and switches between them", async () => {
    const app = await open();
    await app.user.click(await screen.findByRole("button", { name: "Birchwood Labs, workspace menu" }));
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => [option.textContent, option.getAttribute("aria-checked")])).toEqual([
      ["Birchwood Labs", "true"],
      ["Night Shift", "false"],
    ]);
    await app.user.click(screen.getByRole("menuitemradio", { name: "Night Shift" }));
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    expect(app.address()).toBe("/workspace/workspace_nightshift");
    expect(screen.queryByRole("region", { name: "In progress" }) === null).toBe(true);
  });

  test("leads to members, settings and creating a workspace", async () => {
    const app = await open();
    const menu = () => app.user.click(screen.getByRole("button", { name: "Birchwood Labs, workspace menu" }));
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    await menu();
    await app.user.click(await screen.findByRole("menuitem", { name: "Members" }));
    await screen.findByRole("heading", { level: 2, name: "Members" });
    await menu();
    await app.user.click(await screen.findByRole("menuitem", { name: "Settings" }));
    await screen.findByRole("heading", { level: 2, name: "General" });
    await menu();
    await app.user.click(await screen.findByRole("menuitem", { name: "Create a workspace" }));
    await screen.findByRole("heading", { level: 1, name: "Name your workspace" });
  });
});

describe("the account menu", () => {
  const menu = async (app: App, name = "Ana Beatriz Souza, account menu") =>
    app.user.click(await screen.findByRole("button", { name }));

  test("changes the language of everything on screen and remembers it", async () => {
    const app = await open();
    await menu(app);
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Português (Brasil)" }));
    const areas = await screen.findByRole("navigation", { name: "Áreas" });
    expect(await within(areas).findByRole("link", { name: "Decisões, 2 esperando" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Buscar ou pedir ao Scout" })).toBeDefined();
    expect(
      (await screen.findByRole("textbox", { name: "Comece uma thread nova" })).getAttribute("placeholder"),
    ).toBe("Peça a Scout: monte um setor, desenhe um processo, pergunte como o trabalho anda");
    expect(document.documentElement.lang).toBe("pt-BR");
    app.unmount();
    await open(HOME, { server: app.server, store: app.runtime.store, languages: ["en-US"] });
    expect(await screen.findByRole("region", { name: "Em andamento" })).toBeDefined();
  });

  test("the language the person picked is the one sent with the calls that follow", async () => {
    const app = await open();
    expect(app.runtime.language.current).toBe("en");
    await menu(app);
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Português (Brasil)" }));
    await screen.findByRole("navigation", { name: "Áreas" });
    expect(app.runtime.language.current).toBe("pt-BR");
  });

  test("changes the theme and remembers it", async () => {
    const app = await open();
    await menu(app);
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Dark" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(app.runtime.store.getItem(STORAGE_KEYS.theme)).toBe('"dark"');
    await menu(app);
    await app.user.click(await screen.findByRole("menuitemradio", { name: "System" }));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  test("a stored theme that is not one is ignored", async () => {
    const app = await open();
    app.unmount();
    app.runtime.store.setItem(STORAGE_KEYS.theme, '"neon"');
    await open(HOME, { server: app.server, store: app.runtime.store });
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  test("shows who is signed in, leads to the profile and signs out", async () => {
    const app = await open();
    await menu(app);
    expect(await screen.findByText("ana@birchwood.example")).toBeDefined();
    await app.user.click(screen.getByRole("menuitem", { name: "Profile" }));
    await screen.findByRole("heading", { level: 2, name: "Profile" });
    await menu(app);
    await app.user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    expect((await screen.findByRole("status")).textContent).toBe("You signed out.");
    expect(app.address()).toBe("/login?reason=signed_out");
    expect(app.jar.session).toBeUndefined();
  });
});

describe("in progress, in the Principal Agent's column", () => {
  test("lists each run going on, lit, with where it stands", async () => {
    await open();
    await waitFor(() => expect(runsListed()).toBe(2));
    const [first] = within(await inProgress()).getAllByRole("button");
    expect(first?.textContent).toContain("Working");
  });

  test("follows the workspace in real time, without a reload", async () => {
    const app = await open();
    await waitFor(() => expect(runsListed()).toBe(2));
    await act(async () => app.server.setAgentBusy("agt_tally", true));
    await waitFor(() => expect(runsListed()).toBe(3));
    await act(async () => {
      for (const id of ["agt_scout", "agt_ledger", "agt_tally"]) app.server.setAgentBusy(id, false);
    });
    // Asserting on the element itself makes a failing try print the whole document, which Bun can't.
    await waitFor(() => expect(screen.queryByRole("region", { name: "In progress" }) === null).toBe(true));
  });

  test("the top bar has no agents at work: the column is where runs show", async () => {
    await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    expect(screen.queryByRole("region", { name: "At work" }) === null).toBe(true);
    expect(screen.queryByRole("region", { name: "In progress" }) === null).toBe(true);
  });

  test("the channel list is the chat area's: its conversations show in the Conversations column", async () => {
    await open(`${HOME}/threads`);
    const band = await within(await findColumn()).findByRole("region", { name: "Channels" });
    expect(await within(band).findByRole("link", { name: /general/ })).toBeDefined();
  });
});

describe("a lost connection", () => {
  test("shows the banner, reconnects on request and refetches what may have changed", async () => {
    const app = await open();
    await waitFor(() => expect(runsListed()).toBe(2));
    expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true);
    await act(async () => {
      app.server.blockConnections(true);
      app.server.dropConnections();
    });
    const banner = (await screen.findByText("Connection lost. Reconnecting.")).closest('[role="status"]');
    expect(banner).not.toBeNull();
    // Changed while the web could not hear about it.
    app.server.setAgentBusy("agt_tally", true, false);
    app.server.blockConnections(false);
    const before = calls(app, "listAgents");
    await app.user.click(screen.getByRole("button", { name: "Reconnect now" }));
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true));
    await waitFor(() => expect(runsListed()).toBe(3));
    expect(calls(app, "listAgents")).toBeGreaterThan(before);
  });

  test("it also comes back on its own, after the first wait", async () => {
    const app = await open();
    await inProgress();
    await act(async () => app.server.dropConnections());
    await screen.findByText("Connection lost. Reconnecting.");
    await app.advance(500);
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true));
  });

  test("one connection serves the frame and the screen in it", async () => {
    const app = await open(`${HOME}/skills`);
    await screen.findByRole("heading", { level: 1, name: "Skills" });
    expect(app.server.openSockets()).toHaveLength(1);
    await app.user.click(within(rail()).getByRole("link", { name: "Knowledge" }));
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    expect(app.server.openSockets()).toHaveLength(1);
  });
});

describe("the column on a small screen", () => {
  test("it is a drawer with the rail: closed at first, the top bar kept", async () => {
    await setViewportWidth(390);
    const app = await open();
    expect(await screen.findByRole("button", { name: "Search or ask Scout" })).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Areas" }) === null).toBe(true);
    expect(screen.queryByRole("complementary") === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = await screen.findByRole("dialog", { name: "Workspace sidebar" });
    expect(within(drawer).getByRole("navigation", { name: "Areas" })).toBeDefined();
    expect(within(drawer).getByRole("region", { name: "Conversations" })).toBeDefined();
    expect(within(drawer).getByRole("button", { name: "Ana Beatriz Souza, account menu" })).toBeDefined();
  });

  test("a place picked on its rail keeps it open on that place's column; an area closes it, as Escape does", async () => {
    await setViewportWidth(390);
    const app = await open();
    const toggle = await screen.findByRole("button", { name: "Open navigation" });
    await app.user.click(toggle);
    const drawer = await screen.findByRole("dialog");
    await app.user.click(within(drawer).getByRole("link", { name: "Work" }));
    // The page behind is out of reach while the drawer is open: its column says where it went.
    await within(screen.getByRole("dialog")).findByRole("heading", { level: 2, name: "Work" });
    const calendar = within(screen.getByRole("dialog")).getByRole("link", { name: "Calendar" });
    await app.user.click(calendar);
    await screen.findByRole("heading", { level: 1, name: "Calendar" });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    await screen.findByRole("dialog");
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("the settings' sections are in the drawer, and one picked there opens and closes it", async () => {
    await setViewportWidth(390);
    const app = await open(`${HOME}/settings/general`);
    await screen.findByRole("region", { name: "General" });
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = await screen.findByRole("dialog", { name: "Workspace sidebar" });
    await app.user.click(await within(drawer).findByRole("link", { name: "Storage" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(await screen.findByRole("region", { name: "Storage" })).toBeDefined();
  });

  test("the area already open, picked in it, closes it too", async () => {
    await setViewportWidth(390);
    const app = await open();
    await app.user.click(await screen.findByRole("button", { name: "Open navigation" }));
    await app.user.click(within(await screen.findByRole("dialog")).getByRole("link", { name: "Work" }));
    const issues = await within(screen.getByRole("dialog")).findByRole("link", { name: "Issues" });
    await waitFor(() => expect(issues.getAttribute("aria-current")).toBe("page"));
    await app.user.click(issues);
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await screen.findByRole("heading", { level: 1, name: "Issues" });
  });
});

describe("the column on a wide screen", () => {
  test("it collapses, leaving the rail and the top bar, and the choice is remembered", async () => {
    const app = await open();
    await within(await findColumn()).findByRole("region", { name: "Conversations" });
    await app.user.click(screen.getByRole("button", { name: "Hide navigation" }));
    expect(screen.queryByRole("complementary") === null).toBe(true);
    expect(rail()).toBeDefined();
    expect(screen.getByRole("button", { name: "Search or ask Scout" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Show navigation" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    app.unmount();
    const again = await open(HOME, { server: app.server, store: app.runtime.store });
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(screen.queryByRole("complementary") === null).toBe(true);
    await again.user.click(screen.getByRole("button", { name: "Show navigation" }));
    expect(column()).toBeDefined();
  });

  test("collapsed on the settings and shown again, it still leads to their sections", async () => {
    const app = await open(`${HOME}/settings/general`);
    await within(await findColumn()).findByRole("link", { name: "Storage" });
    await app.user.click(screen.getByRole("button", { name: "Hide navigation" }));
    expect(screen.queryByRole("complementary") === null).toBe(true);
    expect(screen.getByRole("region", { name: "General" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Show navigation" }));
    await app.user.click(within(column()).getByRole("link", { name: "Storage" }));
    expect(await screen.findByRole("region", { name: "Storage" })).toBeDefined();
  });

  test("a stored choice that is not one leaves the column shown", async () => {
    const app = await open();
    app.unmount();
    app.runtime.store.setItem(STORAGE_KEYS.sidebar, '{"hidden":true}');
    await open(HOME, { server: app.server, store: app.runtime.store });
    expect(await within(await findColumn()).findByRole("region", { name: "Conversations" })).toBeDefined();
  });
});

describe("the home of a workspace", () => {
  /** A server whose answers to the paths ending in a key are what its function makes of them. */
  const answering = (changes: Record<string, (body: Record<string, unknown>, url: URL) => unknown>) => {
    const server = newServer();
    const fetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = fetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        const parsed = new URL(url, "http://vanr.test");
        const change = Object.entries(changes).find(([end]) => parsed.pathname.endsWith(end))?.[1];
        return change !== undefined && response.ok
          ? Response.json(change(await response.json(), parsed))
          : response;
      };
    };
    return server;
  };
  const AT = "2026-11-14T10:00:00.000Z";
  const sector = (id: string, name: string, paused = false) => ({
    id,
    archivedAt: null,
    budgetPerMonthUsd: null,
    createdAt: AT,
    description: "",
    executionProfile: {},
    name,
    pausedAt: paused ? AT : null,
    pausedReason: paused ? "Printer jam" : null,
    policy: {},
    slug: id,
    status: paused ? "paused" : "active",
    updatedAt: AT,
  });

  test("is the Principal Agent's composer and three things to ask, with nothing that counts or greets", async () => {
    await open(HOME);
    const field = await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(field.getAttribute("placeholder")).toBe(
      "Ask Scout: set up a sector, draw a process, ask how the work is going",
    );
    const starters = screen.getByRole("list", { name: "Messages to begin with" });
    expect(
      within(starters)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Set up a purchasing sector", "Draw a refund process", "Summarize the sectors' week"]);
    const main = screen.getByRole("main");
    // The workspace's name heads the page for screen readers; nothing else is titled.
    expect(
      within(main)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Birchwood Labs"]);
    expect(within(main).queryByText(/work here|waiting for you|Running now/) === null).toBe(true);
    expect(document.title).toContain("Home");
  });

  test("a suggestion fills the field, and the first message opens a thread with the agent", async () => {
    const app = await open(HOME);
    const field = (await screen.findByRole("textbox", { name: "Start a new thread" })) as HTMLTextAreaElement;
    await app.user.click(screen.getByRole("button", { name: "Draw a refund process" }));
    expect(field.value).toBe("Draw a refund process");
    expect(calls(app, "createPrincipalThread")).toBe(0);
    await app.user.type(field, "{Enter}");
    await waitFor(() => expect(app.address()).toMatch(new RegExp(`^${HOME}/agent/msg_\\w+$`)));
    const started = app.server.calls.filter((call) => call.method === "createPrincipalThread");
    expect(started.map((call) => call.params.body)).toEqual(["Draw a refund process"]);
  });

  test("with no Principal Agent it says so in one sentence", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    await open(HOME, { server });
    expect(await screen.findByText("This workspace has no Principal Agent yet")).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Start a new thread" }) === null).toBe(true);
  });

  test("the sectors' column lists the live sectors with their tone, a paused one said so", async () => {
    const sectors = [
      sector("sec_sales", "Sales"),
      sector("sec_print", "Print room", true),
      { ...sector("sec_old", "Old desk"), archivedAt: AT },
    ];
    await open(`${HOME}/sectors/sec_sales`, { server: answering({ "/sectors": () => ({ sectors }) }) });
    const side = await findColumn();
    const print = await within(side).findByRole("link", { name: /Print room/ });
    expect(print.textContent).toBe("Print roompaused");
    expect(print.getAttribute("href")).toBe(`${HOME}/sectors/sec_print`);
    expect(within(side).getByRole("link", { name: "Sales" }).getAttribute("aria-current")).toBe("page");
    expect(within(side).queryByRole("link", { name: "Old desk" }) === null).toBe(true);
  });
});

describe("where focus goes when the drawer or a menu closes", () => {
  const openDrawer = async (app: App) => {
    const opener = await screen.findByRole("button", { name: "Open navigation" });
    await app.user.click(opener);
    return { opener, drawer: await screen.findByRole("dialog", { name: "Workspace sidebar" }) };
  };
  const closed = () => waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  // What has focus, said shortly: a failed comparison of two elements prints the whole page.
  const focused = () => {
    const element = document.activeElement;
    if (element === null || element === document.body) return "the page";
    return element.getAttribute("aria-label") || element.id || element.textContent || element.tagName;
  };

  test("Escape gives focus back to the button that opened the drawer", async () => {
    await setViewportWidth(390);
    const app = await open();
    const { opener, drawer } = await openDrawer(app);
    expect(drawer.contains(document.activeElement)).toBe(true);
    await app.user.keyboard("{Escape}");
    await closed();
    expect(focused()).toBe(opener.getAttribute("aria-label") ?? "");
  });

  test("going somewhere from the drawer moves focus to the content of the new screen", async () => {
    await setViewportWidth(390);
    const app = await open();
    const { drawer } = await openDrawer(app);
    await app.user.click(within(drawer).getByRole("link", { name: "Work" }));
    await app.user.click(await within(screen.getByRole("dialog")).findByRole("link", { name: "Calendar" }));
    await screen.findByRole("heading", { level: 1, name: "Calendar" });
    await closed();
    expect(screen.getByRole("main").id).toBe("content");
    expect(focused()).toBe("content");
  });

  test("going somewhere from a menu inside the drawer does the same", async () => {
    await setViewportWidth(390);
    const app = await open();
    const { drawer } = await openDrawer(app);
    await app.user.click(within(drawer).getByRole("button", { name: "Birchwood Labs, workspace menu" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Members" }));
    await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/settings/members"));
    await closed();
    expect(focused()).toBe("content");
  });

  test("a menu that is dismissed gives focus back to its button", async () => {
    const app = await open();
    const button = await screen.findByRole("button", { name: "Ana Beatriz Souza, account menu" });
    await app.user.click(button);
    await screen.findByRole("menuitem", { name: "Profile" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
    expect(focused()).toBe("Ana Beatriz Souza, account menu");
  });

  test.each([
    [
      "Birchwood Labs, workspace menu",
      "menuitem",
      "Members",
      "/workspace/workspace_birchwood/settings/members",
    ],
    ["Birchwood Labs, workspace menu", "menuitemradio", "Night Shift", "/workspace/workspace_nightshift"],
    [
      "Ana Beatriz Souza, account menu",
      "menuitem",
      "Profile",
      "/workspace/workspace_birchwood/settings/profile",
    ],
  ])(
    "a menu item that goes somewhere moves focus to the content: %s, %s %s",
    async (menu, role, item, address) => {
      const app = await open();
      await app.user.click(await screen.findByRole("button", { name: menu }));
      await app.user.click(await screen.findByRole(role, { name: item }));
      await waitFor(() => expect(app.address()).toBe(address));
      await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
      await waitFor(() => expect(focused()).toBe("content"));
    },
  );

  test("signing out from the menu leaves focus on the title of the sign-in screen", async () => {
    const app = await open();
    await app.user.click(await screen.findByRole("button", { name: "Ana Beatriz Souza, account menu" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    const title = await screen.findByRole("heading", { level: 1, name: "Sign in" });
    await waitFor(() => expect(focused()).toBe(title.textContent));
  });
});

describe("leaving a workspace", () => {
  test("ends its connection, and the connection does not come back", async () => {
    const app = await open();
    await waitFor(() => expect(app.server.openSockets()).toHaveLength(1));
    const asked = app.server.socketsAsked;
    await app.user.click(await screen.findByRole("button", { name: "Ana Beatriz Souza, account menu" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    await waitFor(() => expect(app.server.openSockets()).toEqual([]));
    expect(app.server.closed).toEqual([{ workspaceId: "workspace_birchwood", code: 1000 }]);
    // Longer than the longest wait between two tries: nothing asks for a socket again.
    await app.advance(120_000);
    expect(app.server.socketsAsked).toBe(asked);
    expect(app.clock.pending()).toEqual([]);
  });

  test("switching to another workspace closes the first connection and opens one for the second", async () => {
    const app = await open();
    await waitFor(() => expect(app.server.openSockets()).toHaveLength(1));
    await app.user.click(await screen.findByRole("button", { name: "Birchwood Labs, workspace menu" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Night Shift" }));
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    await waitFor(() =>
      expect(app.server.openSockets().map((socket) => socket.workspaceId)).toEqual(["workspace_nightshift"]),
    );
    expect(app.server.closed).toEqual([{ workspaceId: "workspace_birchwood", code: 1000 }]);
  });
});

describe("desktop host chrome", () => {
  test("marks the frame when hosted by Vanr Desktop, whose window owns the outer chrome", async () => {
    const browserView = await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    const browserFrame = browserView.container.querySelector(".frame");
    expect(browserFrame?.getAttribute("data-desktop")).toBeNull();

    // Setting the desktop marker dynamically (as shell-bridge preload does) adapts the frame in place.
    await act(async () => {
      document.documentElement.dataset.vanrDesktop = "1";
      document.documentElement.dataset.vanrPlatform = "macos";
    });
    await waitFor(() => {
      expect(browserFrame?.getAttribute("data-desktop")).toBe("true");
      expect(browserFrame?.getAttribute("data-desktop-platform")).toBe("macos");
    });
  });
});

describe("command palette role filtering", () => {
  test("hides Skills, Runners, and MCP from a member in the command palette while keeping Skills for an admin", async () => {
    const memberApp = await open(HOME, { signedInAs: "usr_iris" });
    await memberApp.user.click(await screen.findByRole("button", { name: "Search or ask Scout" }));
    const memberField = await screen.findByRole("combobox", { name: "Search or jump to" });
    const memberPalette = screen.getByRole("dialog", { name: "Search or jump to" });
    for (const [query, label] of [
      ["Skills", "Skills"],
      ["Runners", "Runners"],
      ["MCP", "MCP access"],
    ] as const) {
      await memberApp.user.clear(memberField);
      await memberApp.user.type(memberField, query);
      expect(within(memberPalette).queryByRole("option", { name: label }) === null).toBe(true);
    }
    memberApp.unmount();

    const adminApp = await open(HOME, { signedInAs: "usr_ana" });
    await adminApp.user.click(await screen.findByRole("button", { name: "Search or ask Scout" }));
    const adminField = await screen.findByRole("combobox", { name: "Search or jump to" });
    const adminPalette = screen.getByRole("dialog", { name: "Search or jump to" });
    await adminApp.user.type(adminField, "Skills");
    expect(await within(adminPalette).findByRole("option", { name: "Skills" })).toBeDefined();
  });
});
