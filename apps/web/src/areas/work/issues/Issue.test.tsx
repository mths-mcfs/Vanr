import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";

const issuePage = (number: string) => `/workspace/workspace_birchwood/issues/${number}`;

describe("an issue's page", () => {
  test("its description, criteria and details; checking a criterion is saved and shows in the activity", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect(screen.getByText(/^#1, opened by Ana Beatriz Souza /)).toBeDefined();
    // The stage lives in the column control only, not again under the title.
    expect(screen.queryAllByText(/· To do/)).toHaveLength(0);
    // On its own page the title is the h1 and each part's label an h2.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: "Details" })).toBeDefined();
    const details = screen.getByRole("region", { name: "Details" });
    expect(within(details).getByRole("combobox", { name: "With" }).textContent).toContain("Jonas");
    expect(within(details).getByText("Whole workspace")).toBeDefined();
    expect(screen.getByText("Friday").tagName).toBe("STRONG");
    const criteria = screen.getByRole("region", { name: "Acceptance criteria" });
    const paper = within(criteria).getByRole("checkbox", { name: "Paper ordered" });
    expect(paper.getAttribute("aria-checked")).toBe("false");
    await app.user.click(paper);
    await waitFor(() =>
      expect(app.server.work.issues[0]?.criteria.find((c) => c.text === "Paper ordered")?.done).toBe(true),
    );
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(await within(activity).findByText(/Ana Beatriz Souza met “Paper ordered”/)).toBeDefined();
    expect(within(activity).getByText(/Ana Beatriz Souza opened the issue/)).toBeDefined();
    expect(document.title).toBe("#1 Reprint the spring catalogue | Birchwood Labs | Vanr");
  });

  test("a comment is posted, shown, and the box empties", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const box = await screen.findByRole("textbox", { name: "Comment" });
    await app.user.type(box, "Proofs look **sharp**");
    await app.user.click(screen.getByRole("button", { name: "Post comment" }));
    expect(await screen.findByText("Comment posted")).toBeDefined();
    expect((await screen.findByText("sharp")).tagName).toBe("STRONG");
    expect((screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe("");
  });

  test("its priority changes in place, and one action hands it to the workspace's agent while no agent has it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await chooseOption(app, screen.getByRole("combobox", { name: "Priority" }), "Urgent");
    await waitFor(() => expect(app.server.work.issues[0]?.priority).toBe("urgent"));
    const agent = screen.getByRole("region", { name: "Agent" });
    // One agent in the workspace's eyes: no list of agents to pick from.
    expect(within(agent).queryByRole("combobox") === null).toBe(true);
    await app.user.click(within(agent).getByRole("button", { name: "Hand to Scout" }));
    expect(await screen.findByText("Scout is on it")).toBeDefined();
    const session = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(session).findByText("Working")).toBeDefined();
    // The agent is named once: its row says who, the session says how it goes.
    expect(within(agent).getAllByText("Scout")).toHaveLength(1);
    expect(app.server.work.issues[0]?.delegate).toEqual({ type: "agent", id: "agt_scout" });
    expect(within(agent).queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);
    await app.user.click(within(agent).getByRole("button", { name: "Take back" }));
    await waitFor(() => expect(app.server.work.issues[0]?.delegate).toBe(null));
  });

  test("an agent stopped for a reason it can't name says something plain, never the code", async () => {
    const server = newServer();
    const session = server.work.extras.sessions.find((each) => each.issueNumber === 2);
    if (session !== undefined) Object.assign(session, { state: "error", reason: "E_SOCKET_HUP_42" });
    await renderApp({ path: issuePage("2"), signedInAs: "usr_ana", server });
    const region = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(region).findByText("Stopped")).toBeDefined();
    expect(within(region).getByText("something went wrong on the way.")).toBeDefined();
    expect(screen.queryByText(/E_SOCKET_HUP_42/) === null).toBe(true);
  });

  test("a pull request opens only when it is a web address", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 2);
    if (issue !== undefined) issue.pullRequests = ["https://git.example/pr/7", "javascript:alert(1)"];
    await renderApp({ path: issuePage("2"), signedInAs: "usr_ana", server });
    const prs = await screen.findByRole("region", { name: "Related" });
    expect(within(prs).getByRole("link", { name: /https:\/\/git\.example\/pr\/7/ })).toBeDefined();
    expect(within(prs).queryByRole("link", { name: /javascript/ }) === null).toBe(true);
    expect(within(prs).getByText("javascript:alert(1)")).toBeDefined();
  });

  test("a number that doesn't exist, isn't a number, or belongs to a hidden channel reads as not here", async () => {
    const server = newServer();
    const hidden = server.work.issues.find((each) => each.number === 3);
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
    if (hidden !== undefined) hidden.channelId = "ch_board";
    for (const number of ["99", "abc", "0", "3"]) {
      const view = await renderApp({ path: issuePage(number), signedInAs: "usr_iris", server });
      expect(await screen.findByText("This issue isn't here")).toBeDefined();
      expect(screen.getByRole("heading", { level: 1, name: "Issue" })).toBeDefined();
      expect(screen.getByRole("link", { name: "All issues" })).toBeDefined();
      view.unmount();
    }
    expect(
      server.calls.filter((call) => call.method === "getIssueBySeq").map((call) => call.params.issueSeq),
    ).toEqual(["99", "3"]);
  });

  test("a page that did not load says so and loads on retry", async () => {
    const server = newServer();
    server.force("getIssueBySeq", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    expect(await screen.findByText("This issue could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" }),
    ).toBeDefined();
  });
});

describe("an issue's page, after it opened", () => {
  test("the comment box waits while a comment goes out", async () => {
    const server = newServer();
    const held = server.hold("createIssueComment");
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await app.user.type(await screen.findByRole("textbox", { name: "Comment" }), "First");
    await app.user.click(screen.getByRole("button", { name: "Post comment" }));
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
    await act(async () => held.release());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(false),
    );
  });

  test("the due date is saved once the field is left, not while it is typed", async () => {
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana" });
    const due = (await screen.findByLabelText("Due")) as HTMLInputElement;
    fireEvent.change(due, { target: { value: "2026-12-01" } });
    // Long enough for a call sent on the change to reach the server.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(app.server.calls.some((call) => call.method === "updateIssue")).toBe(false);
    fireEvent.blur(due);
    await waitFor(() =>
      expect(app.server.work.issues.find((issue) => issue.number === 2)?.dueDate).toBe("2026-12-01"),
    );
  });

  test("an issue that stops being readable on a later read shows as not here", async () => {
    const app = await renderApp({ path: issuePage("3"), signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Archive the old invoices" });
    await act(async () => {
      app.server.state.channels.push({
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
      const issue = app.server.work.issues.find((each) => each.number === 3);
      if (issue !== undefined) issue.channelId = "ch_board";
      await app.runtime.queryClient.invalidateQueries();
    });
    expect(await screen.findByText("This issue isn't here")).toBeDefined();
  });
});
