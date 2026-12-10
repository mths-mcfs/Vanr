import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { placeOf, sectorTone } from "./shared.tsx";

const LIST = "/workspace/workspace_birchwood/assignments";
const PAGE = (id: string) => `/workspace/workspace_birchwood/assignments/${id}`;

/** The rows of a group of the list, by its label. */
const group = async (name: string) => within(await screen.findByRole("list", { name }));
const panelOf = async () => within(await screen.findByRole("region", { name: "Assignment" }));
/** The identity row the page opens with: the assignment's name, who asked, its state. */
const identityOf = async () =>
  within((await screen.findByRole("heading", { level: 1 })).closest(".vr-identity") as HTMLElement);

describe("the assignments", () => {
  test("grouped by state: what waits on the person, with where it lives; the closed ones folded away", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    expect(await screen.findByRole("heading", { level: 1, name: "Assignments" })).toBeDefined();
    const waiting = await group("Waiting for you");
    const paper = waiting.getByRole("link", { name: /Restock the paper room/ });
    expect(within(paper).getByText("#general")).toBeDefined();
    // The group says it waits; the row says what waits.
    expect(within(paper).getByText("1 decision and 2 more")).toBeDefined();
    // Nothing is running apart from it, and no agent is named on the row: the workspace has one.
    expect(screen.queryByRole("list", { name: "Running" }) === null).toBe(true);
    expect(within(paper).queryByText("Scout") === null).toBe(true);
    expect(screen.queryByRole("link", { name: /Archive last year's jobs/ }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Show 1 closed assignment" }));
    const closed = await group("Done");
    expect(
      within(closed.getByRole("link", { name: /Archive last year's jobs/ })).getByText("done"),
    ).toBeDefined();
  });

  test("someone who can't act sees it running, not waiting on them", async () => {
    await renderApp({ path: LIST, signedInAs: "usr_iris" });
    const running = await group("Running");
    expect(
      within(running.getByRole("link", { name: /Restock the paper room/ })).getByText("working"),
    ).toBeDefined();
    expect(screen.queryByRole("list", { name: "Waiting for you" }) === null).toBe(true);
  });

  test("a new assignment opens on its page, not started, and the owner starts it", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "New assignment" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New assignment" }));
    // The workspace has one agent: nobody picks one.
    expect(dialog.queryByRole("combobox", { name: "Agent" }) === null).toBe(true);
    await app.user.type(await dialog.findByRole("textbox", { name: "Goal" }), "Label every shelf");
    await app.user.click(dialog.getByRole("button", { name: "Create assignment" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Label every shelf" })).toBeDefined();
    expect(app.server.calls.find((each) => each.method === "createAssignment")?.params).toMatchObject({
      agentId: "agt_scout",
    });
    const panel = await panelOf();
    expect(panel.getByText("not started")).toBeDefined();
    expect(panel.getByText("Owner")).toBeDefined();
    expect(panel.getByText(/^Ana Beatriz Souza asked .*, in #general\.$/)).toBeDefined();
    await app.user.click(panel.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Started")).toBeDefined();
    await waitFor(() => expect(panel.getByText("working")).toBeDefined());
  });

  test("no assignments yet: what one is, and how to make one", async () => {
    const server = newServer();
    server.assignments.assignments = [];
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText(/^No assignments yet\./)).toBeDefined();
    expect(screen.getByRole("button", { name: "New assignment" })).toBeDefined();
    expect(screen.queryByRole("searchbox") === null).toBe(true);
  });

  test("a search with no match says so", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    await app.user.type(await screen.findByRole("searchbox", { name: "Search assignments" }), "zebra");
    expect(await screen.findByText("No assignment matches.")).toBeDefined();
    expect(screen.queryByRole("list", { name: "Waiting for you" }) === null).toBe(true);
    expect(screen.queryByText("Done") === null).toBe(true);
  });

  test("a search finds a closed assignment while the closed ones are folded away", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    await app.user.type(await screen.findByRole("searchbox", { name: "Search assignments" }), "archive");
    const closed = await group("Done");
    expect(closed.getByRole("link", { name: /Archive last year's jobs/ })).toBeDefined();
    expect(screen.queryByText("No assignment matches.") === null).toBe(true);
  });

  test("a list that did not load says so and loads on retry", async () => {
    const server = newServer();
    server.force("listAssignments", { kind: "error", status: 503, code: "unavailable" }, 8);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The assignments could not be loaded")).toBeDefined();
    server.unforce("listAssignments");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: /Restock the paper room/ })).toBeDefined();
  });
});

describe("where an assignment lives", () => {
  const sectors = [{ id: "sec_print", name: "Print room" }];

  test("a sector's channel says the sector, in the sector's tone", () => {
    expect(placeOf({ name: "print-queue", sectorId: "sec_print" }, sectors)).toEqual({
      kind: "sector",
      name: "Print room",
      tone: sectorTone("sec_print"),
    });
  });

  test("a channel of the whole workspace says the channel; one the person can't open says so", () => {
    expect(placeOf({ name: "general", sectorId: null }, sectors)).toEqual({
      kind: "channel",
      name: "general",
    });
    expect(placeOf({ name: "old", sectorId: "sec_gone" }, sectors)).toEqual({ kind: "channel", name: "old" });
    expect(placeOf(undefined, sectors)).toEqual({ kind: "hidden" });
  });
});

describe("an assignment's page", () => {
  test("its identity, what it produced and its steps; no agent to pick", async () => {
    const server = newServer();
    const paper = server.assignments.assignments.find((row) => row.id === "asg_paper");
    if (paper !== undefined) paper.findings = ["Six printers, two short of paper."];
    await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana", server });
    const panel = await panelOf();
    expect(panel.getByRole("heading", { level: 1, name: "Restock the paper room" })).toBeDefined();
    // The identity says the assignment's own state; what waits says so on its own groups below.
    expect((await identityOf()).getByText("working")).toBeDefined();
    expect(
      within(await panel.findByRole("article", { name: "Decision" })).getByText("waits for you"),
    ).toBeDefined();
    expect(panel.getByText("Every printer has a week of paper.")).toBeDefined();
    expect(
      within(panel.getByRole("region", { name: "What it produced" })).getByText(/Six printers/),
    ).toBeDefined();
    const steps = within(await panel.findByRole("list", { name: "Steps" }));
    expect(
      within(steps.getByText("Count what is left").closest("li") as HTMLElement).getByText("checked"),
    ).toBeDefined();
    expect(
      within(steps.getByText("Order what is missing").closest("li") as HTMLElement).getByText("doing"),
    ).toBeDefined();
    expect(panel.queryByRole("tab") === null).toBe(true);
  });

  test("pause, resume and close it as done, with a warning for the running job", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana" });
    const panel = await panelOf();
    expect(panel.getByText("1 run")).toBeDefined();
    await app.user.click(panel.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(panel.getByRole("button", { name: "Resume" })).toBeDefined());
    await app.user.click(panel.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(panel.getByRole("button", { name: "Pause" })).toBeDefined());
    await app.user.click(panel.getByRole("button", { name: "Close" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Close the assignment" }));
    expect(dialog.getByText("1 run is still going: closing stops it.")).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Close assignment" }));
    expect(await screen.findByText("Assignment closed")).toBeDefined();
    await waitFor(() => expect(panel.getByText("done")).toBeDefined());
    expect(app.server.assignments.assignments.find((row) => row.id === "asg_paper")?.outcome).toBe("done");
  });

  test("what waits on the owner: a decision, a result and a command, each acted on in place", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana" });
    const panel = await panelOf();
    const decision = within(await panel.findByRole("article", { name: "Decision" }));
    expect(decision.getByText("Which supplier?")).toBeDefined();
    expect(decision.getByText("recommended")).toBeDefined();
    await app.user.click(decision.getByRole("button", { name: "Choose Northpaper" }));
    // Answered, it is one quiet line.
    await waitFor(() => expect(decision.getByText("Chose Northpaper")).toBeDefined());
    expect(decision.queryByRole("button") === null).toBe(true);
    const command = within(panel.getByRole("article", { name: "Command waiting" }));
    await app.user.click(command.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(command.getByText("Denied")).toBeDefined());
    const result = within(panel.getByRole("article", { name: "Result to accept" }));
    expect((await result.findByText("six")).tagName).toBe("STRONG");
    await app.user.click(result.getByRole("checkbox", { name: "Every printer counted" }));
    await waitFor(() =>
      expect(app.server.assignments.assignments[0]?.submissions[0]?.checklist[0]?.verifiedBy).toBe("usr_ana"),
    );
    await app.user.click(result.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(result.getByText("accepted")).toBeDefined());
  });

  test("someone who only follows it sees no actions, its open items, and can ask to take part", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_iris" });
    const panel = await panelOf();
    expect(panel.getByText(/You can follow this assignment/)).toBeDefined();
    expect(panel.queryByRole("button", { name: "Pause" }) === null).toBe(true);
    expect(panel.queryByText("waits for you") === null).toBe(true);
    expect(
      within(panel.getByText("Open items").closest(".vr-row") as HTMLElement).getByText("3"),
    ).toBeDefined();
    const decision = within(await panel.findByRole("article", { name: "Decision" }));
    expect(decision.queryByRole("button", { name: /Choose/ }) === null).toBe(true);
    await app.user.click(panel.getByRole("button", { name: "People" }));
    await app.user.click(await panel.findByRole("button", { name: "Ask to take part" }));
    expect(await panel.findByText("Your request is waiting for the owner")).toBeDefined();
    expect(panel.queryByRole("button", { name: "Ask to take part" }) === null).toBe(true);
  });

  test("the trail read to its end, the files, and back to the assignment", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana" });
    const panel = await panelOf();
    await app.user.click(panel.getByRole("button", { name: /^Activity/ }));
    await waitFor(() =>
      expect(app.address()).toBe("/workspace/workspace_birchwood/assignments/asg_paper?view=trail"),
    );
    expect(await panel.findByText("Scout: asked for a decision")).toBeDefined();
    expect(panel.getByText("Ana Beatriz Souza: started the work")).toBeDefined();
    await waitFor(() => expect(app.server.assignments.assignments[0]?.seen.get("usr_ana")).toBe(3));
    await app.user.click(panel.getByRole("button", { name: "Restock the paper room" }));
    await app.user.click(await panel.findByRole("button", { name: "Files" }));
    expect(await panel.findByText("assignment.md")).toBeDefined();
  });

  test("an assignment of a channel the person can't read shows as not here", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "ch_board",
      workspaceId: "workspace_birchwood",
      name: "board",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-02T09:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    const row = server.assignments.assignments.find((each) => each.id === "asg_paper");
    if (row !== undefined) row.channelId = "ch_board";
    await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_iris", server });
    expect(await screen.findByText(/^This assignment isn't here/)).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Assignment" })).toBeDefined();
    expect(screen.getByRole("link", { name: "All assignments" })).toBeDefined();
  });

  test("a review is approved with a note, and its pull request opens only as a web address", async () => {
    const server = newServer();
    const row = server.assignments.assignments.find((each) => each.id === "asg_paper");
    row?.reviews.push({
      id: "rev_1",
      decidedAt: null,
      decidedBy: null,
      fileIds: [],
      note: null,
      prUrl: "https://git.example/pr/9",
      status: "pending",
      summary: "Adds the order form.",
      title: "Order form",
    });
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_jonas", server });
    const panel = await panelOf();
    const review = within(await panel.findByRole("article", { name: "Review: Order form" }));
    expect(review.getByRole("link", { name: "Open the pull request" }).getAttribute("href")).toBe(
      "https://git.example/pr/9",
    );
    await app.user.type(review.getByRole("textbox", { name: "Note for the agent" }), "Looks right");
    await app.user.click(review.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(review.getByText("approved")).toBeDefined());
    expect(row?.reviews[0]?.note).toBe("Looks right");
  });

  test("a change of language writes the saved spending limit with that language's mark", async () => {
    const server = newServer();
    const paper = server.assignments.assignments.find((each) => each.id === "asg_paper");
    if (paper !== undefined) paper.limits = { ...paper.limits, dollars: 2.5 };
    const app = await renderApp({
      path: `${PAGE("asg_paper")}?view=settings`,
      server,
      signedInAs: "usr_ana",
    });
    const panel = await panelOf();
    await waitFor(async () =>
      expect(
        ((await panel.findByRole("textbox", { name: "Spending limit (USD)" })) as HTMLInputElement).value,
      ).toBe("2.5"),
    );
    await app.user.click(await screen.findByRole("button", { name: "Ana Beatriz Souza, account menu" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Português (Brasil)" }));
    const translated = within(await screen.findByRole("region", { name: "Atribuição" }));
    await waitFor(() =>
      expect(
        (translated.getByRole("textbox", { name: "Limite de gasto (USD)" }) as HTMLInputElement).value,
      ).toBe("2,5"),
    );
  });

  test("the owner sets the limits and resumes jobs on their own", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana" });
    const panel = await panelOf();
    await app.user.click(panel.getByRole("button", { name: "How it runs" }));
    expect(await panel.findByText("lpstat *")).toBeDefined();
    await app.user.type(panel.getByRole("textbox", { name: "Step limit" }), "40");
    // A thousands separator is no amount: the field says so and nothing is saved.
    const dollars = panel.getByRole("textbox", { name: "Spending limit (USD)" });
    await app.user.type(dollars, "10,000");
    expect(
      panel.getByText(/^An amount from 0 to .*, written like 1\.50, with no thousands separator\.$/),
    ).toBeDefined();
    expect((panel.getByRole("button", { name: "Save limits" }) as HTMLButtonElement).disabled).toBe(true);
    await app.user.clear(dollars);
    await app.user.type(dollars, "1,5");
    expect((panel.getByRole("button", { name: "Save limits" }) as HTMLButtonElement).disabled).toBe(true);
    await app.user.clear(dollars);
    await app.user.type(dollars, "1.5");
    await app.user.click(panel.getByRole("button", { name: "Save limits" }));
    await waitFor(() => expect(app.server.assignments.assignments[0]?.limits.steps).toBe(40));
    expect(app.server.assignments.assignments[0]?.limits.dollars).toBe(1.5);
    await app.user.click(panel.getByRole("switch", { name: "Resume interrupted runs on their own" }));
    await waitFor(() => expect(app.server.assignments.assignments[0]?.resumeJobs).toBe(true));
  });

  test("someone who doesn't own it is told only the owner changes how it runs", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_iris" });
    const panel = await panelOf();
    await app.user.click(panel.getByRole("button", { name: "How it runs" }));
    expect(await panel.findByText("Only the owner changes how this assignment runs.")).toBeDefined();
  });
});

describe("asking to take part", () => {
  test("asking again after a no reopens the one request, and letting someone in twice adds them once", async () => {
    const server = newServer();
    const as = (userId: string) => server.fetch({ session: server.sessionFor(userId) });
    const base = "http://localhost/api/v1/workspaces/workspace_birchwood/assignments/asg_paper/join-requests";
    const post = (userId: string, path = "", body: unknown = {}) =>
      as(userId)(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("usr_iris")).status).toBe(201);
    expect((await post("usr_ana", "/usr_iris/decline")).status).toBe(200);
    expect((await post("usr_iris")).status).toBe(201);
    const listed = (await (await as("usr_ana")(base, { method: "GET" })).json()) as {
      requests: { userId: string; status: string }[];
    };
    expect(listed.requests.filter((each) => each.userId === "usr_iris").map((each) => each.status)).toEqual([
      "pending",
    ]);
    expect((await post("usr_ana", "/usr_iris/accept", { role: "comment" })).status).toBe(200);
    expect((await post("usr_ana", "/usr_iris/accept", { role: "comment" })).status).toBe(409);
    const paper = server.assignments.assignments.find((row) => row.id === "asg_paper");
    expect(paper?.people.filter((person) => person.userId === "usr_iris").length).toBe(1);
    expect((await post("usr_iris")).status).toBe(409);
  });
});

describe("an assignment's states, as each person sees them", () => {
  test("requests to take part wait only on who may let people in", async () => {
    const server = newServer();
    const paper = server.assignments.assignments.find((row) => row.id === "asg_paper");
    if (paper !== undefined) {
      paper.people.push({ userId: "usr_iris", role: "decide" });
      paper.pending = { ...paper.pending, decisions: 0, submissions: 0, commands: 0, joinRequests: 2 };
    }
    await renderApp({ path: LIST, signedInAs: "usr_iris", server });
    // She decides but doesn't manage it: the server doesn't even count the requests for her.
    const running = await group("Running");
    expect(running.getByRole("link", { name: /Restock the paper room/ })).toBeDefined();
    expect(screen.queryByRole("list", { name: "Waiting for you" }) === null).toBe(true);
  });

  test("a request to take part waits on an admin who decides: they may let people in", async () => {
    const server = newServer();
    const paper = server.assignments.assignments.find((row) => row.id === "asg_paper");
    if (paper !== undefined)
      paper.pending = {
        ...paper.pending,
        decisions: 0,
        submissions: 0,
        commands: 0,
        reviews: 0,
        joinRequests: 1,
      };
    await renderApp({ path: LIST, signedInAs: "usr_jonas", server });
    const waiting = await group("Waiting for you");
    expect(
      within(waiting.getByRole("link", { name: /Restock the paper room/ })).getByText("1 request to join"),
    ).toBeDefined();
  });

  test("on the assignment's page, too, only what this person may answer waits on them", async () => {
    const server = newServer();
    const paper = server.assignments.assignments.find((row) => row.id === "asg_paper");
    if (paper !== undefined) {
      paper.people.push({ userId: "usr_iris", role: "decide" });
      paper.pending = { ...paper.pending, decisions: 0, submissions: 0, commands: 0, joinRequests: 2 };
    }
    await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_iris", server });
    const panel = await panelOf();
    expect(panel.queryByText("Open items") === null).toBe(true);
    expect((await identityOf()).getByText("working")).toBeDefined();
  });

  test("a public channel the person isn't in can hold a new assignment, and the form says it adds them", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "ch_press",
      workspaceId: "workspace_birchwood",
      name: "press",
      topic: "",
      isGeneral: false,
      visibility: "public",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-02T09:00:00.000Z",
      memberIds: [],
    });
    // The agent is in #press: the server takes an assignment only where its agent is.
    for (const agent of server.agents)
      server.agentWork
        .extra(agent)
        .channels.push({ id: "ch_press", replyMode: "mention", draftFirst: false });
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New assignment" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New assignment" }));
    await app.user.type(await dialog.findByRole("textbox", { name: "Goal" }), "Count the press sheets.");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Channel" }), "#press");
    expect(
      dialog.getByText("You aren't in #press yet: creating the assignment there adds you to it."),
    ).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Create assignment" }));
    await waitFor(() =>
      expect(app.server.assignments.assignments.some((row) => row.channelId === "ch_press")).toBe(true),
    );
    // Creating there joined the person, as on the server.
    expect(server.state.channels.find((channel) => channel.id === "ch_press")?.memberIds).toContain(
      "usr_ana",
    );
  });

  test("an agent that couldn't be loaded says so, with a retry, instead of saying it can't", async () => {
    const server = newServer();
    server.force("listAssignmentEligibleAgents", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New assignment" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New assignment" }));
    expect(await dialog.findByText("The agent could not be loaded")).toBeDefined();
    expect(dialog.queryByText(/can't take an assignment/) === null).toBe(true);
    await app.user.click(dialog.getByRole("button", { name: "Retry" }));
    expect(await dialog.findByRole("textbox", { name: "Goal" })).toBeDefined();
  });

  test("channels that couldn't be loaded say so in the form, with a retry, and the form starts in #general", async () => {
    const server = newServer();
    // The page asks for the channels too: they stay down until the retry.
    server.force("listChannels", { kind: "error", status: 503, code: "unavailable" }, 100);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New assignment" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New assignment" }));
    expect(
      await dialog.findByText(
        "The channels an assignment can live in could not be loaded",
        {},
        { timeout: 8000 },
      ),
    ).toBeDefined();
    server.unforce("listChannels");
    await app.user.click(dialog.getByRole("button", { name: "Retry" }));
    expect(await dialog.findByRole("textbox", { name: "Goal" })).toBeDefined();
    expect(dialog.getByRole("combobox", { name: "Channel" }).textContent).toContain("#general");
  });

  test("requests to take part that couldn't be loaded say so, with a retry", async () => {
    const server = newServer();
    server.force("listAssignmentJoinRequests", { kind: "error", status: 503, code: "unavailable" }, 4);
    await renderApp({ path: `${PAGE("asg_paper")}?view=people`, signedInAs: "usr_ana", server });
    const panel = await panelOf();
    expect(await panel.findByText("The requests to take part could not be loaded")).toBeDefined();
  });

  test("a command rule stopped stays gone when the settings open again", async () => {
    const app = await renderApp({ path: `${PAGE("asg_paper")}?view=settings`, signedInAs: "usr_ana" });
    const panel = await panelOf();
    await app.user.click(await panel.findByRole("button", { name: "Stop allowing" }));
    await waitFor(() => expect(panel.queryByText("lpstat *") === null).toBe(true));
    expect(app.server.assignments.assignments[0]?.rules).toEqual([]);
  });

  test("accepting the result closes the assignment and stops its jobs", async () => {
    const app = await renderApp({ path: PAGE("asg_paper"), signedInAs: "usr_ana" });
    const panel = await panelOf();
    const result = within(await panel.findByRole("article", { name: "Result to accept" }));
    await app.user.click(result.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(panel.getByText("done")).toBeDefined());
    const row = app.server.assignments.assignments[0];
    expect([row?.runningJobs, row?.closedAt !== null]).toEqual([0, true]);
  });
});
