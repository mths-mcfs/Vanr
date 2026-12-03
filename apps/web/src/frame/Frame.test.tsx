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
const calls = (app: App, method: string) => app.server.calls.filter((call) => call.method === method).length;

afterEach(() => setViewportWidth(1024));

describe("navigation", () => {
  test("the rail leads to the six places, and says which one the open screen is in", async () => {
    await open(`${HOME}/wiki`);
    await screen.findByRole("heading", { level: 1, name: "Wiki" });
    const links = within(rail()).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("aria-label")?.split(",")[0])).toEqual([
      "Home",
      "Chat",
      "Agents",
      "Work",
      "Knowledge",
      "Control",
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
        // Home and Agents are places themselves: the rail has them, and the list does not repeat them.
        expect(listed, `${area} in ${id}`).toBe(area === "home" || area === "agents" ? 0 : 1);
        if (area === "home" || area === "agents") expect(onRail).toBe(true);
      }
    }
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
    expect(within(sidebar()).getByRole("link", { name: "Approvals, 2 waiting" }).textContent).toBe(
      "Approvals2",
    );
    expect(within(sidebar()).getByRole("link", { name: "Threads" }).textContent).toBe("Threads");
    expect(within(rail()).getByRole("link", { name: "Home, 3 waiting" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Control, 2 waiting" })).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Work" })).toBeDefined();
  });

  test("failed counter refreshes hide cached badges and can be retried", async () => {
    const app = await open(`${HOME}/wiki`);
    await within(sidebar()).findByRole("link", { name: "Inbox, 3 waiting" });
    await within(sidebar()).findByRole("link", { name: "Approvals, 2 waiting" });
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
    expect(within(sidebar()).queryByRole("link", { name: "Approvals, 2 waiting" })).toBeNull();
    await app.user.click(within(error).getByRole("button", { name: "Retry" }));
    await within(sidebar()).findByRole("link", { name: "Inbox, 3 waiting" });
    await within(sidebar()).findByRole("link", { name: "Approvals, 2 waiting" });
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
    expect(await within(working()).findByText("No agent is at work right now.")).toBeDefined();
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
    expect(screen.getByText(/2 aprovações esperam por você\./)).toBeDefined();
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

describe("agents at work", () => {
  test("lists the agents in the middle of a run, each with a lit sigil that says so", async () => {
    await open();
    const lit = await within(working()).findAllByRole("img");
    expect(
      lit.map((sigil) => [sigil.getAttribute("aria-label"), sigil.hasAttribute("data-working")]),
    ).toEqual([
      ["Scout, at work", true],
      ["Ledger, at work", true],
    ]);
    expect(within(working()).getByRole("button").textContent).toContain("2 working");
  });

  test("follows the workspace in real time, without a reload", async () => {
    const app = await open();
    await within(working()).findByRole("img", { name: "Scout, at work" });
    await act(async () => app.server.setAgentBusy("agt_tally", true));
    await within(working()).findByRole("img", { name: "Tally, at work" });
    await act(async () => {
      for (const id of ["agt_scout", "agt_ledger", "agt_tally"]) app.server.setAgentBusy(id, false);
    });
    expect(await within(working()).findByText("No agent is at work right now.")).toBeDefined();
    expect(screen.getByText(/No agent is at work right now\./, { selector: ".page__lead" })).toBeDefined();
  });

  test("a failure to load the agents says so and can be retried", async () => {
    const server = newServer();
    server.force("listAgents", { kind: "error", status: 403, code: "forbidden" }, 50);
    const app = await open(`${HOME}/wiki`, { server });
    expect(await within(working()).findByText("The agents could not be loaded.")).toBeDefined();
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
    await within(working()).findByRole("img", { name: "Tally, at work" });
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
    const app = await open(`${HOME}/agents`);
    await screen.findByRole("list", { name: "Delegations today" });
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
    expect(await within(working()).findByText("2 working")).toBeDefined();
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
    expect(await within(working()).findByText("No agent is at work right now.")).toBeDefined();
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
    expect(await within(working()).findByText("2 working")).toBeDefined();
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
  const approvals = () => screen.getByRole("region", { name: "Pending approvals" });
  const activity = () => screen.getByRole("region", { name: "Recent activity" });
  /** A server whose overview answers what `change` makes of it. */
  const withOverview = (change: (overview: Record<string, unknown>) => Record<string, unknown>) => {
    const server = newServer();
    const fetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = fetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        return url.endsWith("/overview") && response.ok
          ? Response.json(change(await response.json()))
          : response;
      };
    };
    return server;
  };

  test("a budget event refreshes the share on the budget card", async () => {
    let budgetSpentPct = 38;
    const server = withOverview((overview) => ({ ...overview, budgetSpentPct }));
    const app = await open(HOME, { server });
    expect((await cards())[0]).toContain("38%");
    budgetSpentPct = 112.4;
    await act(async () =>
      app.server.emit("workspace_birchwood", {
        type: "budget.threshold_reached",
        agentId: "agt_scout",
        spentUsd: 112.4,
        budgetUsd: 100,
      }),
    );
    await waitFor(async () => expect((await cards())[0]).toContain("112%"));
  });

  test("says who works here and what waits, with a card for the budget, the decisions and the runs", async () => {
    await open();
    expect(
      await screen.findByText(
        "4 people and 3 agents work here. Scout and Ledger are at work. 2 approvals are waiting for you.",
      ),
    ).toBeDefined();
    expect(await cards()).toEqual([
      "Agent budget38% of this month's budget spentSee usage",
      "Waiting for your decision2 requestsSee approvals",
      "Running now2 runs",
    ]);
    expect(screen.queryByRole("heading", { level: 2, name: "First steps" }) === null).toBe(true);
  });

  test("a member without the right to see usage has no budget card, whatever the server answers", async () => {
    const server = withOverview((overview) => ({ ...overview, budgetSpentPct: 38 }));
    const app = await open(HOME, { server, signedInAs: "usr_iris" });
    expect(
      await screen.findByText("4 people and 3 agents work here. Scout and Ledger are at work."),
    ).toBeDefined();
    expect(await cards()).toEqual([
      "Waiting for your decision0 requestsNothing to decide",
      "Running now2 runs",
    ]);
    expect(screen.getByRole("main").textContent).not.toContain("38%");
    expect(calls(app, "getUsage")).toBe(0);
  });

  test("only the requests this person decides are listed, not the ones they may read", async () => {
    const app = await open(HOME, { signedInAs: "usr_iris" });
    await within(await screen.findByRole("main")).findByText("Nothing is waiting for your approval.");
    expect(screen.queryByRole("article") === null).toBe(true);
    // The server did answer some.
    const answered = await app.runtime.api.client.api.listApprovals({
      workspaceId: "workspace_birchwood",
      query: { status: "pending" },
    });
    expect(answered.map((approval) => approval.decidable)).toEqual([false, false]);
  });

  /** Both of the fake server's requests are Ana's to decide; the invoices run out first. */
  const openTwoRequests = async (agents = 3) => {
    const server = withOverview((overview) => ({
      ...overview,
      agents,
      myApprovalQueue: server.control.approvals.filter(({ approval }) => approval.status === "pending")
        .length,
    }));
    for (const { approval } of server.control.approvals) approval.agentId = "agt_scout";
    const app = await open(HOME, { server });
    const listed = () => within(approvals()).getAllByRole("article");
    await waitFor(() => expect(listed()).toHaveLength(2));
    /** Presses what approves in the card at a place of the list, whichever request that is by now. */
    const pressAt = async (place: number) => {
      const button = within(listed()[place] as HTMLElement).queryByRole("button", { name: /^(Let it|Send)/ });
      if (button !== null) await app.user.click(button);
    };
    const names = () => listed().map((card) => card.getAttribute("aria-label"));
    return { app, server, names, pressAt, first: listed()[0] as HTMLElement };
  };
  const BOTH = ["Email the October invoices", "Post in #print-queue"];

  test("an approved request stays in its place with its receipt and Undo, and leaves the count", async () => {
    const { app, names, pressAt, first } = await openTwoRequests();
    expect(names()).toEqual(BOTH);
    await pressAt(0);
    const receipt = await within(first).findByRole("region", { name: "What the agent changed" });
    expect(within(receipt).getByRole("button", { name: "Undo" })).toBeDefined();
    expect(names()).toEqual(BOTH);
    // Decided ones never take a pending one's place among those the server answers.
    const unfiltered = (call: (typeof app.server.calls)[number]) => call.params.status !== "pending";
    expect(app.server.calls.filter((call) => call.method === "listApprovals").some(unfiltered)).toBe(false);
    await waitFor(async () => expect((await cards())[1]).toContain("1 request"));
    expect(within(sidebar()).getByRole("link", { name: "Approvals, 1 waiting" })).toBeDefined();
    expect(document.activeElement?.textContent).toBe("Pending approvals");
  });

  test("a decided request goes with the right to read it, and what is pending stays", async () => {
    const { server, names, pressAt, first } = await openTwoRequests();
    const receipt = { name: "What the agent changed" };
    await pressAt(0);
    await within(first).findByRole("region", receipt);
    await act(async () => server.dropFromChannel("usr_ana", "ch_print"));
    await waitFor(() => expect(names()).toEqual(["Post in #print-queue"]));
    await pressAt(0);
    await within(approvals()).findByRole("region", receipt);
    server.force("getApproval", { kind: "error", status: 404, code: "not_found" });
    const resolved = { type: "approval.resolved", approvalId: "apr_post" };
    await act(async () => server.emit("workspace_birchwood", resolved));
    await within(approvals()).findByText("Nothing is waiting for your approval.");
  });

  test("a double-click on an approval decides only that request", async () => {
    const { app, server, pressAt } = await openTwoRequests();
    await pressAt(0);
    await waitFor(async () => expect((await cards())[1]).toContain("1 request"));
    await pressAt(0);
    expect(calls(app, "approveApproval")).toBe(1);
    const other = server.control.approvals.find(({ approval }) => approval.id === "apr_post");
    expect(other?.approval.status).toBe("pending");
  });

  test("the last request decided keeps its receipt in a workspace whose agents are all archived", async () => {
    const { names, pressAt } = await openTwoRequests(0);
    await pressAt(0);
    await pressAt(1);
    await waitFor(async () => expect((await cards())[1]).toContain("0 requests"));
    expect(names()).toEqual(BOTH);
  });

  test("a decision someone else took first is said, even when the list is read before the answer", async () => {
    const { app, server, pressAt, first } = await openTwoRequests();
    const stored = server.control.approvals.find(({ approval }) => approval.id === "apr_invoices");
    if (stored === undefined) throw new Error("the fake server has no invoices request");
    stored.approval.status = "rejected";
    const answer = server.delay("approveApproval");
    await pressAt(0);
    await act(async () =>
      server.emit("workspace_birchwood", { type: "approval.resolved", approvalId: "apr_invoices" }),
    );
    await waitFor(() => expect(first.dataset.status).toBe("rejected"));
    await act(async () => answer.release());
    expect(await screen.findByText("Someone already decided this request.")).toBeDefined();
    expect(calls(app, "approveApproval")).toBe(1);
  });

  test("so it is to an admin who decided for an owner who left, once the request is no longer theirs to read", async () => {
    const { app, server, names, pressAt } = await openTwoRequests();
    const stored = server.control.approvals.find(({ approval }) => approval.id === "apr_invoices");
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    const [general] = server.state.channels;
    if (stored === undefined || scout === undefined || general === undefined) throw new Error("not seeded");
    scout.ownerUserId = stored.approval.ownerUserId = "usr_left";
    server.state.channels.push({ ...general, id: "ch_secret", visibility: "private", memberIds: [] });
    stored.approval.channelId = "ch_secret";
    stored.approval.status = "rejected";
    const answer = server.delay("approveApproval");
    await pressAt(0);
    // Another request's decision, still on its way at the end, does not keep this one's card.
    const other = server.hold("approveApproval");
    await pressAt(1);
    await act(async () =>
      server.emit("workspace_birchwood", { type: "approval.resolved", approvalId: "apr_invoices" }),
    );
    await waitFor(() => expect(names()).toEqual(["Post in #print-queue"]));
    // Whatever leaves the page with it has left before the answer comes.
    await app.advance(0);
    await act(async () => answer.release());
    expect(await screen.findByText("Someone already decided this request.")).toBeDefined();
    await waitFor(() => expect(app.container.querySelectorAll(".home__approvals > li")).toHaveLength(1));
    await act(async () => other.release());
  });

  test("a long queue shows five requests and how many more there are", async () => {
    const server = newServer();
    const [first] = server.control.approvals;
    if (first === undefined) throw new Error("the fake server has no approval");
    server.control.approvals = Array.from({ length: 7 }, (_, index) => ({
      ...first,
      approval: { ...first.approval, id: `apr_${index}` },
    }));
    await open(HOME, { server });
    await waitFor(() => expect(within(approvals()).getAllByRole("article")).toHaveLength(5));
    expect(within(approvals()).getByRole("link", { name: "2 more approvals" }).getAttribute("href")).toBe(
      `${HOME}/approvals`,
    );
  });

  test("the latest runs are listed, and one opens in the run panel", async () => {
    const app = await open();
    const rows = await within(await screen.findByRole("region", { name: "Recent activity" })).findAllByRole(
      "button",
    );
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Scout Summarized the print queueDone"),
      expect.stringContaining("Scout Checked the paper stockFailed"),
    ]);
    expect(app.server.calls.find((call) => call.method === "listRuns")?.params.limit).toBe("8");
    await app.user.click(rows[0] as HTMLElement);
    expect(await screen.findByRole("dialog", { name: "Run" })).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "getRun")?.params.runId).toBe("run_scout_1");
  });

  test("losing a channel drops what its runs were asked for at once", async () => {
    const app = await open();
    await within(activity()).findByText(/Summarized the print queue/);
    await waitFor(() => expect(app.server.openSockets()[0]?.channels).toContain("ch_general"));
    const late = app.server.delay("listRuns");
    await act(async () => app.server.dropFromChannel("usr_ana", "ch_general"));
    await waitFor(() =>
      expect(within(activity()).queryByText(/Summarized the print queue/) === null).toBe(true),
    );
    await act(async () => late.release());
  });

  const losePrivateChannel = async (channelId: string | null) => {
    const server = newServer();
    const [general] = server.state.channels;
    if (general === undefined) throw new Error("the fake server has no channel");
    if (channelId === null)
      server.state.channels.push({ ...general, id: "ch_private", visibility: "private" });
    const [run] = server.agentWork.runs;
    if (run === undefined) throw new Error("the fake server has no run");
    run.channelId = channelId;
    const app = await open(HOME, { server });
    await within(activity()).findByText(/Summarized the print queue/);
    await waitFor(() => expect(server.openSockets()[0]?.channels).toContain("ch_private"));
    const late = server.delay("listRuns");
    const before = calls(app, "listRuns");
    const ended = { type: "run.stopped", agentId: run.agentId, runId: run.id };
    await act(async () => server.emit("workspace_birchwood", ended));
    await waitFor(() => expect(calls(app, "listRuns")).toBe(before + 1));
    server.agentWork.runs = server.agentWork.runs.filter((candidate) => candidate !== run);
    await act(async () => server.dropFromChannel("usr_ana", "ch_private"));
    const gone = () => expect(screen.queryByText(/Summarized the print queue/) === null).toBe(true);
    await waitFor(gone);
    await act(async () => late.release());
    await within(activity()).findByText(/Checked the paper stock/);
    gone();
  };

  test("losing a private channel only a run is in drops its text, and a read on its way can't bring it back", () =>
    losePrivateChannel("ch_private"));

  test("so does losing the private channel a delegated run was asked in, which the run does not name", () =>
    losePrivateChannel(null));

  /** A private channel Ana joins while Home is open, with a run someone delegated from it. */
  const joinPrivateChannel = () => {
    const server = newServer();
    const [general] = server.state.channels;
    const [run] = server.agentWork.runs;
    if (general === undefined || run === undefined) throw new Error("not seeded");
    const { runs } = server.agentWork;
    const join = () => {
      server.state.channels.push({ ...general, id: "ch_joined", visibility: "private" });
      runs.unshift({ ...run, id: "run_delegated", channelId: null, what: "Asked in private" });
    };
    const leave = async () => {
      server.state.channels.pop();
      runs.shift();
      await act(async () => server.dropFromChannel("usr_ana", "ch_joined"));
    };
    const ended = { type: "run.stopped", agentId: run.agentId, runId: run.id };
    const readRuns = () => act(async () => server.emit("workspace_birchwood", ended));
    const asked = () => within(activity()).queryByText(/Asked in private/) !== null;
    const following = () => server.openSockets()[0]?.channels.includes("ch_joined");
    return { server, run, runs, join, leave, readRuns, asked, following };
  };

  test("a delegated run waits for the channels to be read again, and goes with one joined meanwhile", async () => {
    const { server, run, join, leave, readRuns, asked, following } = joinPrivateChannel();
    const app = await open(HOME, { server });
    await within(activity()).findByText(/Summarized the print queue/);
    const before = calls(app, "listChannels");
    // The first time the channel is lost again before it could be followed: its run never shows.
    for (const lost of [true, false]) {
      join();
      const channels = server.hold("listChannels");
      await readRuns();
      await waitFor(() => expect(calls(app, "listChannels")).toBe(before + (lost ? 1 : 2)));
      expect(asked()).toBe(false);
      if (lost) await leave();
      const reads = calls(app, "listRuns");
      await act(async () => channels.release());
      // Once to see whether it is still there, and once more for the list when it is not.
      await waitFor(() => expect(calls(app, "listRuns")).toBe(reads + (lost ? 2 : 1)));
      await waitFor(() => expect([asked(), following()]).toEqual([!lost, !lost]));
      expect(within(activity()).getAllByRole("listitem")).toHaveLength(lost ? 2 : 3);
    }
    // Once shown it stays through the next reads, which ask for the channels no more.
    run.what = "Summarized it again";
    await readRuns();
    await within(activity()).findByText(/Summarized it again/);
    expect([asked(), calls(app, "listChannels")]).toEqual([true, before + 2]);
    await leave();
    await waitFor(() => expect(asked()).toBe(false));
  });

  test("channels asked for before the run came do not let it in, however late they are answered", async () => {
    const { server, join, asked, following } = joinPrivateChannel();
    const runs = server.hold("listRuns");
    const channels = server.delay("listChannels");
    const app = await open(HOME, { server });
    const before = calls(app, "listChannels");
    join();
    await act(async () => runs.release());
    await waitFor(() => expect(calls(app, "listChannels")).toBe(before + 1));
    await act(async () => channels.release());
    await waitFor(() => expect([asked(), following()]).toEqual([true, true]));
  });

  test("channels that can't be read are said where only delegated runs wait for them, and can be retried", async () => {
    const { server, runs, join, readRuns, asked } = joinPrivateChannel();
    runs.length = 0;
    const app = await open(HOME, { server });
    join();
    server.force("listChannels", { kind: "error", status: 403, code: "forbidden" });
    await readRuns();
    const alert = await within(activity()).findByRole("alert");
    expect(asked()).toBe(false);
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(asked()).toBe(true));
  });

  test("without active agents the runs of archived ones stay listed, under the first steps", async () => {
    await open(HOME, {
      server: withOverview((overview) => ({ ...overview, agents: 0, myApprovalQueue: 0 })),
    });
    expect(await screen.findByRole("heading", { level: 2, name: "First steps" })).toBeDefined();
    await waitFor(() => expect(within(activity()).getAllByRole("button")).toHaveLength(2));
  });

  test("a failure in the approvals or the activity leaves the rest of the page", async () => {
    const server = newServer();
    server.force("listApprovals", { kind: "error", status: 403, code: "forbidden" });
    server.force("listRuns", { kind: "error", status: 403, code: "forbidden" });
    const app = await open(HOME, { server });
    for (const part of [approvals, activity]) {
      const alert = await within(part()).findByRole("alert");
      await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    }
    expect(await within(approvals()).findAllByRole("article")).toHaveLength(1);
    expect(await within(activity()).findAllByRole("listitem")).toHaveLength(2);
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
