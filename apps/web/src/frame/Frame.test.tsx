import { afterEach, describe, expect, test } from "bun:test";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, newTestRuntime, renderApp, setViewportWidth } from "../../test/app.tsx";
import { AppProviders } from "../app/context.tsx";
import { ReservedScreen } from "../app/screens.tsx";
import { STORAGE_KEYS } from "../platform/storage.ts";
import { ROUTE_IDS, ROUTES } from "../routes.ts";
import { AREA_ROUTES, SECTIONS } from "./sections.ts";

const HOME = "/workspace/workspace_birchwood";
const open = (path = HOME, options: Partial<Parameters<typeof renderApp>[0]> = {}) =>
  renderApp({ path, signedInAs: "usr_ana", ...options });
const rail = () => screen.getByRole("navigation", { name: "Areas" });
const sidebar = () => screen.getByRole("complementary", { name: "Workspace sidebar" });
const working = () => screen.getByRole("region", { name: "At work" });
/** The links of that name on the rail and in the list beside it: a place and its area share one. */
const both = (name: string) => within(sidebar()).findAllByRole("link", { name });
const calls = (app: App, method: string) => app.server.calls.filter((call) => call.method === method).length;

afterEach(() => {
  setViewportWidth(1024);
  delete document.documentElement.dataset.vanrDesktop;
  delete document.documentElement.dataset.vanrPlatform;
});

describe("navigation", () => {
  test("the rail leads to the eight places, and says which one the open screen is in", async () => {
    await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    const links = within(rail()).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("aria-label")?.split(",")[0])).toEqual([
      "Home",
      "Principal Agent",
      "Decisions",
      "Sectors",
      "Chat",
      "Desk",
      "Work",
      "Knowledge",
    ]);
    expect(
      links
        .filter((link) => link.hasAttribute("aria-current"))
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Knowledge"]);
    // Chat opens the conversation everyone is in.
    const chat = within(rail()).getByRole("link", { name: /^Chat/ });
    await waitFor(() => expect(chat.getAttribute("href")).toBe(`${HOME}/channel/ch_general`));
  });

  test("every area is one link in the sidebar, whatever place is open", async () => {
    const app = await open();
    for (const { id, route } of SECTIONS) {
      await act(() =>
        app.runtime.router.navigate({ to: `${HOME}${ROUTES[route].path.split("$workspaceId")[1]}` }),
      );
      const links = within(sidebar())
        .getAllByRole("navigation")
        .flatMap((nav) => within(nav).getAllByRole("link"));
      for (const area of AREA_ROUTES) {
        const href = ROUTES[area].path.replace("$workspaceId", "workspace_birchwood");
        const listed = links.filter(
          (link) => link.getAttribute("href") === href && !rail().contains(link),
        ).length;
        const onRail = links.some((link) => link.getAttribute("href") === href && rail().contains(link));
        // Home, the Principal Agent and Desk are places themselves: the rail has them, and the
        // list does not repeat them.
        const railOnly = SECTIONS.some((section) => section.route === area && !section.areas.includes(area));
        expect(listed, `${area} in ${id}`).toBe(railOnly ? 0 : 1);
        if (railOnly) expect(onRail).toBe(true);
      }
    }
  });

  test("the Principal Agent's place lists its threads in place of the channels, and + starts a new one", async () => {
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
    const place = within(rail()).getByRole("link", { name: "Principal Agent" });
    expect(place.getAttribute("href")).toBe(`${HOME}/agent`);
    expect(place.hasAttribute("aria-current")).toBe(true);
    const threads = within(sidebar()).getByRole("region", { name: "Threads" });
    const listed = await within(threads).findByRole("link", { name: "Set up the support sector" });
    expect(listed.getAttribute("href")).toBe(`${HOME}/agent/msg_support`);
    expect(within(sidebar()).queryByRole("region", { name: "Channels" })).toBeNull();
    expect(within(sidebar()).queryByRole("button", { name: "New tab" })).toBeNull();
    await app.user.click(within(sidebar()).getByRole("button", { name: "New thread" }));
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(app.address()).toBe(`${HOME}/agent`);
  });

  test("the agent's page, its skills and its runners are in the Principal Agent's place", async () => {
    const app = await open(`${HOME}/skills`);
    await screen.findByRole("heading", { level: 1, name: "Skills" });
    const current = () =>
      within(rail())
        .getAllByRole("link")
        .filter((link) => link.hasAttribute("aria-current"))
        .map((link) => link.getAttribute("aria-label"));
    expect(current()).toEqual(["Principal Agent"]);
    await act(() => app.runtime.router.navigate({ to: `${HOME}/agents/agt_scout` }));
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    expect(current()).toEqual(["Principal Agent"]);
    expect(within(sidebar()).getByRole("region", { name: "Threads" })).toBeDefined();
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

  test("Home is not marked as open on the screens under it", async () => {
    await open(`${HOME}/issues`);
    await screen.findByRole("heading", { level: 1, name: "Issues" });
    expect(within(rail()).getByRole("link", { name: /^Home/ }).getAttribute("aria-current")).toBeNull();
  });

  test("what waits for the person is counted beside the area and on its place, with a spoken name", async () => {
    await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(await within(sidebar()).findByRole("link", { name: "Inbox, 3 waiting" })).toBeDefined();
    const decisions = await both("Decisions, 2 waiting");
    expect(decisions.map((link) => [rail().contains(link), link.textContent])).toEqual([
      [true, ""],
      [false, "Decisions2"],
    ]);
    // The approvals list is one view of the same queue: its link carries no second count.
    expect(within(sidebar()).getByRole("link", { name: "Approvals" }).textContent).toBe("Approvals");
    expect(within(sidebar()).getByRole("link", { name: "Threads" }).textContent).toBe("Threads");
    expect(within(rail()).getByRole("link", { name: "Home, 3 waiting" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Sectors" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Work" })).toBeDefined();
  });

  test("failed counter refreshes hide cached badges and can be retried", async () => {
    const app = await open(`${HOME}/wiki`);
    await within(sidebar()).findByRole("link", { name: "Inbox, 3 waiting" });
    await both("Decisions, 2 waiting");
    const counts = await app.runtime.api.client.api.listNotificationCounts({
      workspaceId: "workspace_birchwood",
    });
    app.server.force("getOverview", { kind: "error", status: 200, code: "malformed" });
    app.server.force("listNotificationCounts", { kind: "error", status: 200, code: "malformed" });
    await act(async () => {
      app.server.emit("workspace_birchwood", {
        type: "approval.resolved",
        approvalId: "appr_1",
        agentId: "agt_scout",
      });
      app.server.emit("workspace_birchwood", {
        type: "notification.counts_updated",
        counts,
      });
    });
    const error = await within(sidebar()).findByRole("alert");
    expect(within(sidebar()).queryByRole("link", { name: "Inbox, 3 waiting" })).toBeNull();
    expect(within(sidebar()).queryAllByRole("link", { name: "Decisions, 2 waiting" })).toHaveLength(0);
    await app.user.click(within(error).getByRole("button", { name: "Retry" }));
    await within(sidebar()).findByRole("link", { name: "Inbox, 3 waiting" });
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
    expect(await within(working()).findByText("No run is going right now.")).toBeDefined();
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
    await screen.findByRole("navigation", { name: "Áreas" });
    expect(
      within(screen.getByRole("complementary", { name: "Barra do espaço de trabalho" })).getByRole("link", {
        name: "Caixa de entrada, 3 esperando",
      }),
    ).toBeDefined();
    expect(screen.getByText(/2 decisões esperam por você\./)).toBeDefined();
    expect(document.documentElement.lang).toBe("pt-BR");
    app.unmount();
    await open(HOME, { server: app.server, store: app.runtime.store, languages: ["en-US"] });
    expect(await screen.findByRole("region", { name: "Em atividade" })).toBeDefined();
  });

  test("the language the person picked is the one sent with the calls that follow", async () => {
    const app = await open();
    expect(app.runtime.language.current).toBe("en");
    await menu(app);
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Português (Brasil)" }));
    await screen.findByRole("region", { name: "Em atividade" });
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

describe("at work", () => {
  test("shows only the Principal Agent's face, lit, and how many runs are going", async () => {
    await open();
    const lit = await within(working()).findAllByRole("img");
    expect(
      lit.map((sigil) => [sigil.getAttribute("aria-label"), sigil.hasAttribute("data-working")]),
    ).toEqual([["Scout, at work", true]]);
    expect(within(working()).getByRole("button").textContent).toContain("2 runs");
  });

  test("a run with no Principal Agent in it only counts", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    await act(async () => app.server.setAgentBusy("agt_scout", false));
    await waitFor(() => expect(within(working()).queryAllByRole("img")).toHaveLength(0));
    expect(within(working()).getByRole("button").textContent).toContain("1 run");
  });

  test("follows the workspace in real time, without a reload", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    await act(async () => app.server.setAgentBusy("agt_tally", true));
    await within(working()).findByText("3 runs");
    await act(async () => {
      for (const id of ["agt_scout", "agt_ledger", "agt_tally"]) app.server.setAgentBusy(id, false);
    });
    expect(await within(working()).findByText("No run is going right now.")).toBeDefined();
    expect(screen.getByText(/No agent is at work right now\./, { selector: ".page__lead" })).toBeDefined();
  });

  test("a failure to load the agents says so and can be retried", async () => {
    const server = newServer();
    server.force("listAgents", { kind: "error", status: 403, code: "forbidden" }, 50);
    const app = await open(`${HOME}/wiki`, { server });
    expect(await within(working()).findByText("What is at work could not be loaded.")).toBeDefined();
    server.unforce("listAgents");
    await app.user.click(within(working()).getByRole("button", { name: "Retry" }));
    await within(working()).findByRole("img", { name: "Scout, at work" });
  });

  test("the channel list is the chat area's: its conversations show in the Channels band", async () => {
    await open();
    const band = screen.getByRole("region", { name: "Channels" });
    expect(await within(band).findByRole("link", { name: /general/ })).toBeDefined();
  });
});

describe("a lost connection", () => {
  test("shows the banner, reconnects on request and refetches what may have changed", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    expect(screen.queryByText("Connection lost. Reconnecting.")).toBeNull();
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
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.")).toBeNull());
    await within(working()).findByText("3 runs");
    expect(calls(app, "listAgents")).toBeGreaterThan(before);
  });

  test("it also comes back on its own, after the first wait", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    await act(async () => app.server.dropConnections());
    await screen.findByText("Connection lost. Reconnecting.");
    await app.advance(500);
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.")).toBeNull());
  });

  test("one connection serves the frame and the screen in it", async () => {
    const app = await open(`${HOME}/skills`);
    await screen.findByRole("heading", { level: 1, name: "Skills" });
    expect(app.server.openSockets()).toHaveLength(1);
    await app.user.click(within(sidebar()).getByRole("link", { name: "Wiki" }));
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    expect(app.server.openSockets()).toHaveLength(1);
  });
});

describe("the sidebar on a small screen", () => {
  test("it is a drawer: closed at first, with the working agents kept in the header", async () => {
    await setViewportWidth(390);
    const app = await open();
    expect(await within(working()).findByText("2 runs")).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Areas" })).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = await screen.findByRole("dialog", { name: "Workspace sidebar" });
    expect(within(drawer).getByRole("navigation", { name: "Areas" })).toBeDefined();
    expect(within(drawer).getByRole("region", { name: "Channels" })).toBeDefined();
    expect(within(drawer).getByRole("button", { name: "Ana Beatriz Souza, account menu" })).toBeDefined();
  });

  test("it closes on navigating and on Escape", async () => {
    await setViewportWidth(390);
    const app = await open();
    const toggle = await screen.findByRole("button", { name: "Open navigation" });
    await app.user.click(toggle);
    await app.user.click(within(await screen.findByRole("dialog")).getByRole("link", { name: "Routines" }));
    await screen.findByRole("heading", { level: 1, name: "Routines" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    await screen.findByRole("dialog");
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("no working agents, no count in the header", async () => {
    await setViewportWidth(390);
    await open("/workspace/workspace_nightshift");
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    expect(await within(working()).findByText("No run is going right now.")).toBeDefined();
    expect(within(working()).queryByRole("button")).toBeNull();
  });
});

describe("the sidebar on a wide screen", () => {
  test("the list collapses to the rail, and the choice is remembered", async () => {
    const app = await open();
    await screen.findByRole("region", { name: "Channels" });
    await app.user.click(screen.getByRole("button", { name: "Hide navigation" }));
    expect(screen.queryByRole("region", { name: "Channels" })).toBeNull();
    expect(within(sidebar()).getByRole("navigation", { name: "Areas" })).toBeDefined();
    expect(await within(working()).findByText("2 runs")).toBeDefined();
    expect(screen.getByRole("button", { name: "Show navigation" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    app.unmount();
    const again = await open(HOME, { server: app.server, store: app.runtime.store });
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(screen.queryByRole("region", { name: "Channels" })).toBeNull();
    await again.user.click(screen.getByRole("button", { name: "Show navigation" }));
    expect(screen.getByRole("region", { name: "Channels" })).toBeDefined();
  });

  test("a stored choice that is not one leaves the sidebar shown", async () => {
    const app = await open();
    app.unmount();
    app.runtime.store.setItem(STORAGE_KEYS.sidebar, '{"hidden":true}');
    await open(HOME, { server: app.server, store: app.runtime.store });
    expect(await screen.findByRole("region", { name: "Channels" })).toBeDefined();
  });
});

describe("the home of a workspace", () => {
  const cards = async () =>
    within(await screen.findByRole("list", { name: "Where things stand" }))
      .getAllByRole("listitem")
      .map((card) => card.textContent);
  const card = async (label: string) => (await screen.findByText(label)).closest("li") as HTMLElement;
  const pulse = () => screen.getByRole("region", { name: "Sectors" });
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
  const withOverview = (change: (overview: Record<string, unknown>) => Record<string, unknown>) =>
    answering({ "/overview": change });
  const AT = "2026-11-14T10:00:00.000Z";
  const item = (
    id: string,
    kind: string,
    dueAt: string | null = null,
    sectorId: string | null = "sec_print",
  ) => ({
    id,
    approvalId: kind === "action_approval" ? `apr_${id}` : null,
    createdAt: AT,
    createdBy: null,
    dueAt,
    effect: null,
    kind,
    payload: {},
    processRunId: null,
    resolution: null,
    resolvedAt: null,
    resolvedBy: null,
    sectorId,
    status: "pending",
    subjectId: null,
    subjectKind: null,
    summary: "",
    title: id,
    updatedAt: AT,
  });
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

  test("a budget event refreshes the share on the budget card", async () => {
    let budgetSpentPct = 38;
    const server = withOverview((overview) => ({ ...overview, budgetSpentPct }));
    const app = await open(HOME, { server });
    expect((await card("Agent budget")).textContent).toContain("38%");
    budgetSpentPct = 112.4;
    await act(async () =>
      app.server.emit("workspace_birchwood", {
        type: "budget.threshold_reached",
        agentId: "agt_scout",
        spentUsd: 112.4,
        budgetUsd: 100,
      }),
    );
    await waitFor(async () => expect((await card("Agent budget")).textContent).toContain("112%"));
  });

  test("says who works here and what waits, with a card for the decisions, the Principal Agent, the runs and the budget", async () => {
    await open(HOME, { server: withOverview((overview) => ({ ...overview, budgetSpentPct: 38 })) });
    expect(
      await screen.findByText(
        "4 people and 3 agents work here. Scout and Ledger are at work. 2 decisions are waiting for you.",
      ),
    ).toBeDefined();
    expect(await cards()).toEqual([
      "Waiting for your decision2 decisions2 due within a dayOpen the queue",
      "Principal AgentScout at workTalk to ScoutIts settings",
      "Running now2 runs",
      "Agent budget38% of this month's budget spentSee usage",
    ]);
    expect(screen.queryByRole("heading", { level: 2, name: "First steps" }) === null).toBe(true);
  });

  test("a member without the right to see usage has no budget card, whatever the server answers", async () => {
    const server = withOverview((overview) => ({ ...overview, budgetSpentPct: 38 }));
    const app = await open(HOME, { server, signedInAs: "usr_iris" });
    expect(
      await screen.findByText("4 people and 3 agents work here. Scout and Ledger are at work."),
    ).toBeDefined();
    expect((await cards()).map((each) => each?.slice(0, 7))).toEqual(["Waiting", "Princip", "Running"]);
    expect(screen.getByRole("main").textContent).not.toContain("38%");
    expect(calls(app, "getUsage")).toBe(0);
  });

  test("a budget nobody has spent from yet has no card", async () => {
    await open(HOME, { server: withOverview((overview) => ({ ...overview, budgetSpentPct: 0 })) });
    expect((await cards()).map((each) => each?.slice(0, 7))).toEqual(["Waiting", "Princip", "Running"]);
  });

  test("the decisions card has the amber dot while some wait, and always leads to the queue", async () => {
    let myApprovalQueue = 1;
    const app = await open(HOME, { server: withOverview((overview) => ({ ...overview, myApprovalQueue })) });
    const decisions = () => card("Waiting for your decision");
    const dot = async () => (await decisions()).querySelector(".side__decision") !== null;
    const link = within(await decisions()).getByRole("link", { name: "Open the queue" });
    expect([await dot(), link.getAttribute("href")]).toEqual([true, `${HOME}/decisions`]);
    myApprovalQueue = 0;
    await act(async () =>
      app.server.emit("workspace_birchwood", { type: "approval.resolved", approvalId: "apr_invoices" }),
    );
    await within(await decisions()).findByText("Nothing to decide");
    expect(await dot()).toBe(false);
    expect(within(await decisions()).getByRole("link", { name: "Open the queue" })).toBeDefined();
  });

  test("the count adds the approvals the person may answer to every other open item they may resolve", async () => {
    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const later = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    // The approval in the queue is one of the overview's two, or one this person may only read.
    const decisions = [
      item("dec_post", "action_approval", soon),
      item("dec_gap", "knowledge_gap", soon),
      item("dec_ask", "process_ask", later),
      item("dec_handoff", "desk_handoff"),
    ];
    await open(HOME, { server: answering({ "/decisions": () => ({ decisions, nextCursor: null }) }) });
    expect(await screen.findByText(/5 decisions are waiting for you\./)).toBeDefined();
    expect((await card("Waiting for your decision")).textContent).toBe(
      "Waiting for your decision5 decisions3 due within a dayOpen the queue",
    );
    expect(await both("Decisions, 5 waiting")).toHaveLength(2);
  });

  test("a page full of read-only approvals does not invent 99+, and paging finds later resolvable items", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => item(`dec_ro_${i}`, "action_approval"));
    const page2 = [item("dec_ro_100", "action_approval")];
    const server = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": (_body, url) =>
        url.searchParams.get("cursor") === "p2"
          ? { decisions: page2, nextCursor: null }
          : { decisions: page1, nextCursor: "p2" },
    });
    const app = await open(HOME, { server });
    const decisionsCard = await card("Waiting for your decision");
    await within(decisionsCard).findByText("Nothing to decide");
    expect(decisionsCard.textContent).toBe(
      "Waiting for your decision0 decisionsNothing to decideOpen the queue",
    );
    expect(screen.queryByRole("link", { name: /Decisions, .* waiting/ }) === null).toBe(true);
    app.unmount();

    const serverWithLaterGap = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": (_body, url) =>
        url.searchParams.get("cursor") === "p2"
          ? {
              decisions: [
                item(
                  "dec_gap_1",
                  "knowledge_gap",
                  new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
                ),
                item("dec_gap_2", "desk_handoff"),
              ],
              nextCursor: null,
            }
          : { decisions: page1, nextCursor: "p2" },
    });
    await open(HOME, { server: serverWithLaterGap });
    expect(await screen.findByText(/2 decisions are waiting for you\./)).toBeDefined();
    expect((await card("Waiting for your decision")).textContent).toBe(
      "Waiting for your decision2 decisionsOpen the queue",
    );
    expect(await both("Decisions, 2 waiting")).toHaveLength(2);
  });

  test("100 resolvable decisions announce a lower bound when more pages remain, and exact 100 when done", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => item(`dec_gap_${i}`, "knowledge_gap"));
    const truncatedServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions: page1, nextCursor: "p2" }),
    });
    const app = await open(HOME, { server: truncatedServer });
    expect(await screen.findByText(/At least 100 decisions are waiting for you\./)).toBeDefined();
    expect((await card("Waiting for your decision")).textContent).toBe(
      "Waiting for your decision99+ decisionsOlder items in the queue were not checked.Open the queue",
    );
    expect(await both("Decisions, 100 or more waiting")).toHaveLength(2);
    app.unmount();

    const exactServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions: page1, nextCursor: null }),
    });
    await open(HOME, { server: exactServer });
    expect(await screen.findByText(/100 decisions are waiting for you\./)).toBeDefined();
    expect((await card("Waiting for your decision")).textContent).toBe(
      "Waiting for your decision99+ decisionsOpen the queue",
    );
    expect(await both("Decisions, 100 waiting")).toHaveLength(2);
  });

  test("hitting the scan limit with unread pages never claims Nothing to decide or hides the nav cue", async () => {
    const server = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": (_body, url) => {
        const page = Number(url.searchParams.get("cursor") ?? "1");
        return {
          decisions: [item(`dec_sales_p${page}`, "knowledge_gap", null, "sec_sales")],
          nextCursor: String(page + 1),
        };
      },
      "/sectors/sec_sales/members": () => ({
        members: [{ createdAt: AT, role: "member", sectorId: "sec_sales", userId: "usr_iris" }],
      }),
    });
    await open(HOME, { server, signedInAs: "usr_iris" });
    const decisionsCard = await card("Waiting for your decision");
    await within(decisionsCard).findByText("Older open items were not checked here.");
    expect(within(decisionsCard).queryByText("Nothing to decide") === null).toBe(true);
    expect(decisionsCard.querySelector(".side__decision") !== null).toBe(true);
    expect(await screen.findByText(/Older open items could not all be checked here\./)).toBeDefined();
    expect(await both("Decisions, older items not checked")).toHaveLength(2);
  });

  test("a 403 membership check settles as not a lead, while a 500 fails the decisions card and retries", async () => {
    const decisions = [item("dec_print", "knowledge_gap", null, "sec_print")];
    const forbiddenServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions, nextCursor: null }),
    });
    forbiddenServer.force("listSectorMembers", { kind: "error", status: 403, code: "forbidden" });
    const first = await open(HOME, { server: forbiddenServer, signedInAs: "usr_iris" });
    const firstCard = await card("Waiting for your decision");
    await within(firstCard).findByText("Nothing to decide");
    expect(within(firstCard).queryByRole("alert") === null).toBe(true);
    first.unmount();

    const failingServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions, nextCursor: null }),
      "/sectors/sec_print/members": () => ({
        members: [{ createdAt: AT, role: "lead", sectorId: "sec_print", userId: "usr_iris" }],
      }),
    });
    failingServer.force("listSectorMembers", { kind: "error", status: 500, code: "internal" });
    const second = await open(HOME, { server: failingServer, signedInAs: "usr_iris" });
    expect(await card("Principal Agent")).toBeDefined();
    const alert = await within(await card("Waiting for your decision")).findByRole("alert");
    expect(alert.textContent).toContain("The waiting decisions could not be loaded.");
    await second.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(async () =>
      expect((await card("Waiting for your decision")).textContent).toContain("1 decision"),
    );
  });

  test("a plain member only counts non-approval items from sectors they lead, and hides admin-only links", async () => {
    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const decisions = [
      item("dec_print", "knowledge_gap", soon, "sec_print"),
      item("dec_sales", "knowledge_gap", soon, "sec_sales"),
      item("dec_global", "premise_challenged", soon, null),
    ];
    const memberServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions, nextCursor: null }),
      "/sectors/sec_print/members": () => ({
        members: [{ createdAt: AT, role: "member", sectorId: "sec_print", userId: "usr_iris" }],
      }),
      "/sectors/sec_sales/members": () => ({
        members: [{ createdAt: AT, role: "member", sectorId: "sec_sales", userId: "usr_iris" }],
      }),
    });
    // Without a Principal Agent yet, a plain member is not told to name one.
    for (const agent of memberServer.agents) agent.isPrimary = false;
    const app = await open(HOME, { server: memberServer, signedInAs: "usr_iris" });
    const decisionsCard = await card("Waiting for your decision");
    await within(decisionsCard).findByText("Nothing to decide");
    expect(decisionsCard.querySelector(".side__decision") === null).toBe(true);
    expect(screen.queryByText(/waiting for you/) === null).toBe(true);
    expect(screen.queryByRole("link", { name: /Decisions, .* waiting/ }) === null).toBe(true);
    // Plain members cannot name a Principal Agent or create a sector.
    const principalCard = await card("Principal Agent");
    expect(within(principalCard).queryByRole("link", { name: "Set it up in Settings" }) === null).toBe(true);
    expect(within(principalCard).getByText("An admin sets it up")).toBeDefined();
    expect(within(pulse()).queryByRole("link", { name: "Set up a sector" }) === null).toBe(true);
    app.unmount();

    const leadServer = answering({
      "/overview": (overview) => ({ ...overview, myApprovalQueue: 0 }),
      "/decisions": () => ({ decisions, nextCursor: null }),
      "/sectors/sec_print/members": () => ({
        members: [{ createdAt: AT, role: "lead", sectorId: "sec_print", userId: "usr_iris" }],
      }),
      "/sectors/sec_sales/members": () => ({
        members: [{ createdAt: AT, role: "member", sectorId: "sec_sales", userId: "usr_iris" }],
      }),
    });
    await open(HOME, { server: leadServer, signedInAs: "usr_iris" });
    expect(await screen.findByText(/1 decision is waiting for you\./)).toBeDefined();
    expect((await card("Waiting for your decision")).textContent).toBe(
      "Waiting for your decision1 decision1 due within a dayOpen the queue",
    );
    expect(await both("Decisions, 1 waiting")).toHaveLength(2);
  });

  test("decisions that fail to load leave the rest of the home, and can be retried from the card", async () => {
    const server = answering({ "/overview": (overview) => ({ ...overview, budgetSpentPct: 38 }) });
    server.force("listDecisions", { kind: "error", status: 403, code: "forbidden" });
    const app = await open(HOME, { server });
    expect(await cards()).toHaveLength(4);
    expect(await card("Principal Agent")).toBeDefined();
    expect(await card("Running now")).toBeDefined();
    expect(await card("Agent budget")).toBeDefined();
    expect(await within(pulse()).findByText(/^No sectors yet\./)).toBeDefined();
    const decisionsCard = await card("Waiting for your decision");
    const alert = await within(decisionsCard).findByRole("alert");
    expect(alert.textContent).toContain("The waiting decisions could not be loaded.");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(async () =>
      expect((await card("Waiting for your decision")).textContent).toContain("2 decisions"),
    );
  });

  test("the Principal Agent has a card with whether it works, a way to talk to it when reachable, and its settings", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout === undefined) throw new Error("the fake server has no Scout");
    scout.isPrimary = true;
    const app = await open(HOME, { server });
    const principal = await card("Principal Agent");
    expect(within(principal).getByText("Scout")).toBeDefined();
    expect(within(principal).getByText("at work")).toBeDefined();
    expect(
      within(principal)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Talk to Scout", `${HOME}/agent`],
      ["Its settings", `${HOME}/settings/agent`],
    ]);
    app.unmount();

    scout.reachable = false;
    await open(HOME, { server });
    const unreachable = await card("Principal Agent");
    expect(
      within(unreachable)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([["Its settings", `${HOME}/settings/agent`]]);
  });

  test("with no Principal Agent, an admin's card says so and leads to setting it up", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    await open(HOME, { server });
    expect((await card("Principal Agent")).textContent).toBe("Principal AgentNone yetSet it up in Settings");
  });

  test("with no sector yet, the pulse says what one is and leads to setting one up", async () => {
    await open();
    await cards();
    const empty = await within(pulse()).findByText(/^No sectors yet\./);
    expect(within(empty).getByRole("link", { name: "Set up a sector" }).getAttribute("href")).toBe(
      `${HOME}/sectors`,
    );
  });

  test("the pulse names the live sectors, the paused ones first and said so, each a link to it", async () => {
    const sectors = [
      sector("sec_sales", "Sales"),
      sector("sec_print", "Print room", true),
      { ...sector("sec_old", "Old desk"), archivedAt: AT },
      sector("sec_finance", "Finance"),
    ];
    await open(HOME, { server: answering({ "/sectors": () => ({ sectors }) }) });
    await cards();
    const list = await within(pulse()).findByRole("list", { name: "Sectors" });
    expect(
      within(list)
        .getAllByRole("link")
        .map((link) => [link.getAttribute("aria-label"), link.getAttribute("href")]),
    ).toEqual([
      ["Print room, paused by its kill switch", `${HOME}/sectors/sec_print`],
      ["Finance, running", `${HOME}/sectors/sec_finance`],
      ["Sales, running", `${HOME}/sectors/sec_sales`],
    ]);
    expect(within(pulse()).getByText(/^2 running/).textContent).toBe("2 running · 1 paused");
    expect(within(pulse()).getByRole("link", { name: "See all sectors" }).getAttribute("href")).toBe(
      `${HOME}/sectors`,
    );
  });

  test("sectors that fail to load leave the rest of the home, and can be retried", async () => {
    const server = newServer();
    server.force("listSectors", { kind: "error", status: 403, code: "forbidden" });
    const app = await open(HOME, { server });
    expect(await cards()).toHaveLength(4);
    const alert = await within(pulse()).findByRole("alert");
    expect(alert.textContent).toContain("The sectors could not be loaded.");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(pulse()).findByText(/^No sectors yet\./)).toBeDefined();
  });

  test.each([
    ["one person", { people: 1 }, true],
    ["no agent", { agents: 0 }, true],
    ["people and agents", {}, false],
  ])("a workspace with %s: the first steps show only while someone is missing", async (_, change, shown) => {
    await open(HOME, { server: withOverview((overview) => ({ ...overview, ...change })) });
    await cards();
    const steps = screen.queryByRole("region", { name: "First steps" });
    expect(steps !== null).toBe(shown);
    if (steps === null) return;
    const hrefs = within(steps)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    // Sector first: no step adds an agent.
    expect(hrefs).toEqual([`${HOME}/sectors`, `${HOME}/settings/members`, `${HOME}/agent`]);
  });

  test("a failure to load says so and can be retried", async () => {
    const server = newServer();
    server.force("getOverview", { kind: "error", status: 403, code: "forbidden" });
    const app = await open(HOME, { server });
    const alert = await within(screen.getByRole("main")).findByRole("alert");
    expect(alert.textContent).toContain("This could not be loaded");
    expect(alert.textContent).toContain("You don't have permission to do that.");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByText(/4 people and 3 agents work here\./);
  });
});

describe("where focus goes when the drawer or a menu closes", () => {
  const openDrawer = async (app: App) => {
    const opener = await screen.findByRole("button", { name: "Open navigation" });
    await app.user.click(opener);
    return { opener, drawer: await screen.findByRole("dialog", { name: "Workspace sidebar" }) };
  };
  const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
    await app.user.click(within(drawer).getByRole("link", { name: "Routines" }));
    await screen.findByRole("heading", { level: 1, name: "Routines" });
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
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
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
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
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
  test("keeps the floating window chrome in a normal browser and drops it when hosted by Vanr Desktop", async () => {
    const browserView = await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    const browserFrame = browserView.container.querySelector(".frame");
    expect(browserFrame?.getAttribute("data-desktop")).toBeNull();
    expect(browserView.container.querySelector(".frame__window")).not.toBeNull();

    // Setting the desktop marker dynamically (as shell-bridge preload does) adapts the frame in place.
    await act(async () => {
      document.documentElement.dataset.vanrDesktop = "1";
      document.documentElement.dataset.vanrPlatform = "macos";
    });
    await waitFor(() => {
      expect(browserFrame?.getAttribute("data-desktop")).toBe("true");
      expect(browserFrame?.getAttribute("data-desktop-platform")).toBe("macos");
      expect(browserView.container.querySelector(".frame__window")).toBeNull();
    });
  });
});
