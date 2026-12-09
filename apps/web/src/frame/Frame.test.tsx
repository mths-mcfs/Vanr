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
    expect(within(sidebar()).queryByRole("region", { name: "Channels" }) === null).toBe(true);
    expect(within(sidebar()).queryByRole("button", { name: "New tab" }) === null).toBe(true);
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
    expect(within(sidebar()).queryByRole("link", { name: "Inbox, 3 waiting" }) === null).toBe(true);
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
      await waitFor(() => expect(screen.getByRole("main").querySelector("h1") !== null, id).toBe(true));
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
    expect(
      (await screen.findByRole("textbox", { name: "Comece uma thread nova" })).getAttribute("placeholder"),
    ).toBe("Peça a Scout: monte um setor, desenhe um processo, pergunte como o trabalho anda");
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
    expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true);
    await act(async () => {
      app.server.blockConnections(true);
      app.server.dropConnections();
    });
    const banner = (await screen.findByText("Connection lost. Reconnecting.")).closest('[role="status"]');
    expect(banner !== null).toBe(true);
    // Changed while the web could not hear about it.
    app.server.setAgentBusy("agt_tally", true, false);
    app.server.blockConnections(false);
    const before = calls(app, "listAgents");
    await app.user.click(screen.getByRole("button", { name: "Reconnect now" }));
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true));
    await within(working()).findByText("3 runs");
    expect(calls(app, "listAgents")).toBeGreaterThan(before);
  });

  test("it also comes back on its own, after the first wait", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    await act(async () => app.server.dropConnections());
    await screen.findByText("Connection lost. Reconnecting.");
    await app.advance(500);
    await waitFor(() => expect(screen.queryByText("Connection lost. Reconnecting.") === null).toBe(true));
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
    expect(screen.queryByRole("navigation", { name: "Areas" }) === null).toBe(true);
    expect(screen.queryByRole("complementary") === null).toBe(true);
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
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await app.user.click(screen.getByRole("button", { name: "Open navigation" }));
    await screen.findByRole("dialog");
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("no working agents, no count in the header", async () => {
    await setViewportWidth(390);
    await open("/workspace/workspace_nightshift");
    await screen.findByRole("heading", { level: 1, name: "Night Shift" });
    expect(await within(working()).findByText("No run is going right now.")).toBeDefined();
    expect(within(working()).queryByRole("button") === null).toBe(true);
  });
});

describe("the sidebar on a wide screen", () => {
  test("the list collapses to the rail, and the choice is remembered", async () => {
    const app = await open();
    await screen.findByRole("region", { name: "Channels" });
    await app.user.click(screen.getByRole("button", { name: "Hide navigation" }));
    expect(screen.queryByRole("region", { name: "Channels" }) === null).toBe(true);
    expect(within(sidebar()).getByRole("navigation", { name: "Areas" })).toBeDefined();
    expect(await within(working()).findByText("2 runs")).toBeDefined();
    expect(screen.getByRole("button", { name: "Show navigation" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    app.unmount();
    const again = await open(HOME, { server: app.server, store: app.runtime.store });
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    expect(screen.queryByRole("region", { name: "Channels" }) === null).toBe(true);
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
  test("keeps the floating window chrome in a normal browser and drops it when hosted by Vanr Desktop", async () => {
    const browserView = await open();
    await screen.findByRole("heading", { level: 1, name: "Birchwood Labs" });
    const browserFrame = browserView.container.querySelector(".frame");
    expect(browserFrame?.getAttribute("data-desktop")).toBeNull();
    expect(browserView.container.querySelector(".frame__window") !== null).toBe(true);

    // Setting the desktop marker dynamically (as shell-bridge preload does) adapts the frame in place.
    await act(async () => {
      document.documentElement.dataset.vanrDesktop = "1";
      document.documentElement.dataset.vanrPlatform = "macos";
    });
    await waitFor(() => {
      expect(browserFrame?.getAttribute("data-desktop")).toBe("true");
      expect(browserFrame?.getAttribute("data-desktop-platform")).toBe("macos");
      expect(browserView.container.querySelector(".frame__window") === null).toBe(true);
    });
  });
});
