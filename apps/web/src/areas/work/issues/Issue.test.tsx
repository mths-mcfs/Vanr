import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";

const issuePage = (number: string) => `/workspace/workspace_birchwood/issues/${number}`;
const AT = "2026-11-14T10:00:00.000Z";

function withSectors(sectors: { id: string; name: string }[]) {
  const server = newServer();
  const baseFetch = server.fetch.bind(server);
  const body = sectors.map((sector) => ({
    id: sector.id,
    archivedAt: null,
    budgetPerMonthUsd: null,
    createdAt: AT,
    description: "",
    executionProfile: {},
    name: sector.name,
    pausedAt: null,
    pausedReason: null,
    policy: {},
    slug: sector.id,
    status: "active",
    updatedAt: AT,
  }));
  server.fetch = (jar) => {
    const send = baseFetch(jar);
    return async (url, init) => {
      const response = await send(url, init);
      const parsed = new URL(url, "http://vanr.test");
      if (parsed.pathname.endsWith("/sectors") && response.ok) {
        return Response.json({ sectors: body });
      }
      return response;
    };
  };
  return server;
}

describe("an issue's page", () => {
  test("its description, details and delegation drawer; checking a criterion inside the drawer is saved and shows in the activity", async () => {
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

    // Zero technical AI pollution by default: criteria, USD cap and agent controls stay hidden until opened.
    expect(screen.queryByRole("region", { name: "Acceptance criteria" }) === null).toBe(true);
    expect(screen.queryByRole("region", { name: "Agent" }) === null).toBe(true);
    expect(screen.queryByLabelText("Cap per session (US$)") === null).toBe(true);
    expect(screen.queryByRole("region", { name: "Agent session" }) === null).toBe(true);

    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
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

  test("its priority changes in place, and Delegation & AI hands it to the agent while no agent has it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await chooseOption(app, screen.getByRole("combobox", { name: "Priority" }), "Urgent");
    await waitFor(() => expect(app.server.work.issues[0]?.priority).toBe("urgent"));

    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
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
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana", server });
    // Closed by default: session logs stay hidden while the trigger shows the delegated agent summary chip.
    expect(screen.queryByRole("region", { name: "Agent session" }) === null).toBe(true);
    expect(await screen.findByText("Scout")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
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

describe("human task detail (PR-13)", () => {
  test("priority maps Normal to medium and preserves No priority (none)", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const priority = () => screen.getByRole("combobox", { name: "Priority" });
    await chooseOption(app, priority(), "Normal");
    await waitFor(() => {
      expect(app.server.work.issues[0]?.priority).toBe("medium");
      expect(priority().textContent).toBe("Normal");
      expect(priority().hasAttribute("disabled")).toBe(false);
    });
    await chooseOption(app, priority(), "No priority");
    await waitFor(() => {
      expect(app.server.work.issues[0]?.priority).toBe("none");
      expect(priority().textContent).toBe("No priority");
    });
  });

  test("inline title and Markdown description edits preserve bullet lists without creating AI criteria", async () => {
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });

    // Edit title inline.
    await app.user.click(screen.getByRole("button", { name: "Edit title" }));
    const titleInput = screen.getByRole("textbox", { name: "Title" });
    await app.user.clear(titleInput);
    await app.user.type(titleInput, "Draft the Q4 release notes{Enter}");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Draft the Q4 release notes" }),
    ).toBeDefined();
    expect(app.server.work.issues[1]?.title).toBe("Draft the Q4 release notes");

    // Edit description inline with Markdown lists: must stay plain Markdown, never split into criteria.
    await app.user.click(screen.getByRole("button", { name: "Add a description" }));
    const descBox = screen.getByRole("textbox", { name: "Description" });
    await app.user.click(descBox);
    await app.user.paste("Highlights:\n- Faster board drag\n- Named checklists");
    await app.user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Faster board drag")).toBeDefined();
    expect(screen.getByText("Named checklists").tagName).toBe("LI");
    expect(app.server.work.issues[1]?.description).toBe(
      "Highlights:\n- Faster board drag\n- Named checklists",
    );
    expect(app.server.work.issues[1]?.criteria).toEqual([]);
  });

  test("startDate and dueDate validate startDate <= dueDate on the UI before calling the server", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    // Seeded dueDate for #1 is 2026-11-11.
    const start = screen.getByLabelText("Start") as HTMLInputElement;
    fireEvent.change(start, { target: { value: "2026-11-20" } });
    expect(screen.getByRole("alert").textContent).toBe("Start date must be on or before the due date.");
    fireEvent.blur(start);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(app.server.calls.some((call) => call.method === "updateIssue")).toBe(false);

    // Fix startDate <= dueDate -> saves cleanly.
    fireEvent.change(start, { target: { value: "2026-11-05" } });
    expect(screen.queryByRole("alert") === null).toBe(true);
    fireEvent.blur(start);
    await waitFor(() => expect(app.server.work.issues[0]?.startDate).toBe("2026-11-05"));
  });

  test("project switching updates projectId and derives the task's sector from project.sectorId", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details = screen.getByRole("region", { name: "Details" });
    expect(within(details).getByText("Whole workspace")).toBeDefined();

    await chooseOption(app, within(details).getByRole("combobox", { name: "Project" }), "Spring catalogue");
    await waitFor(() => expect(server.work.issues[0]?.projectId).toBe("prj_catalogue"));
    expect(await within(details).findByRole("link", { name: /Print room/ })).toBeDefined();
  });

  test("named checklists support creating, renaming, adding items with Enter, toggling progress, assignee/due, and deleting", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const section = screen.getByRole("region", { name: "Checklists" });
    expect(within(section).getByText("No checklists yet.")).toBeDefined();

    await app.user.click(within(section).getByRole("button", { name: "Add checklist" }));
    await app.user.type(within(section).getByRole("textbox", { name: "Checklist name" }), "Pre-press{Enter}");
    expect(await within(section).findByText("Pre-press")).toBeDefined();
    expect(within(section).getByText("0/0")).toBeDefined();

    // Rename checklist inline.
    await app.user.click(within(section).getByRole("button", { name: "Rename Pre-press" }));
    const renameInput = within(section).getByRole("textbox", { name: "Checklist name" });
    await app.user.clear(renameInput);
    await app.user.type(renameInput, "Press checklist{Enter}");
    expect(await within(section).findByText("Press checklist")).toBeDefined();

    // Quick-add two items with Enter.
    const addItem = within(section).getByRole("textbox", { name: "Add item to Press checklist" });
    await app.user.type(addItem, "Check ink levels{Enter}");
    expect(await within(section).findByRole("checkbox", { name: "Check ink levels" })).toBeDefined();
    await app.user.type(addItem, "Verify paper weight{Enter}");
    expect(await within(section).findByRole("checkbox", { name: "Verify paper weight" })).toBeDefined();
    expect(within(section).getByText("0/2")).toBeDefined();

    // Toggle first item -> progress updates to 1/2.
    await app.user.click(within(section).getByRole("checkbox", { name: "Check ink levels" }));
    await waitFor(() => expect(within(section).getByText("1/2")).toBeDefined());

    // Set item assignee and due date.
    await chooseOption(
      app,
      within(section).getByRole("combobox", { name: "Assignee for Check ink levels" }),
      "Jonas Lind",
    );
    await waitFor(() =>
      expect(
        app.server.work.checklists[0]?.items.find((i) => i.title === "Check ink levels")?.assigneeId,
      ).toBe("usr_jonas"),
    );
    const itemDue = within(section).getByLabelText("Due date for Check ink levels") as HTMLInputElement;
    fireEvent.change(itemDue, { target: { value: "2026-11-10" } });
    fireEvent.blur(itemDue);
    await waitFor(() =>
      expect(app.server.work.checklists[0]?.items.find((i) => i.title === "Check ink levels")?.dueDate).toBe(
        "2026-11-10",
      ),
    );

    // Delete second item and then delete checklist.
    await app.user.click(within(section).getByRole("button", { name: "Remove Verify paper weight" }));
    await waitFor(() =>
      expect(within(section).queryByRole("checkbox", { name: "Verify paper weight" }) === null).toBe(true),
    );
    expect(within(section).getByText("1/1")).toBeDefined();

    await app.user.click(within(section).getByRole("button", { name: "Delete checklist Press checklist" }));
    await waitFor(() => expect(within(section).getByText("No checklists yet.")).toBeDefined());
  });

  test("structured tags picker creates, applies, removes, and respects D7 for workspace tag deletion", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details = screen.getByRole("region", { name: "Details" });
    expect(within(details).getByText("No tags")).toBeDefined();

    // Open tags popover, create a new rose-colored tag, and verify it applies to the task.
    await app.user.click(within(details).getByRole("button", { name: "Manage tags" }));
    const popover = await screen.findByRole("dialog", { name: "Task tags" });
    await app.user.type(within(popover).getByRole("textbox", { name: "Filter tags" }), "Print");
    await app.user.click(within(popover).getByRole("button", { name: "Rose" }));
    await app.user.click(within(popover).getByRole("button", { name: "Create “Print”" }));
    await waitFor(() => expect(app.server.work.issues[0]?.labels).toEqual(["Print"]));
    expect(app.server.work.workTags.find((tag) => tag.name === "Print")?.color).toBe("rose");

    // Admin sees delete button for workspace tag (D7).
    expect(await within(popover).findByRole("button", { name: "Delete tag Print" })).toBeDefined();
    await app.user.keyboard("{Escape}");

    // Remove tag chip from task.
    await app.user.click(within(details).getByRole("button", { name: "Remove tag Print" }));
    await waitFor(() => expect(app.server.work.issues[0]?.labels).toEqual([]));

    // Non-admin member cannot see delete button on workspace-global tag (D7).
    app.unmount();
    const memberApp = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server: app.server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const memberDetails = screen.getByRole("region", { name: "Details" });
    await memberApp.user.click(within(memberDetails).getByRole("button", { name: "Manage tags" }));
    const memberPopover = await screen.findByRole("dialog", { name: "Task tags" });
    expect(await within(memberPopover).findByRole("button", { name: "Toggle tag Print" })).toBeDefined();
    expect(within(memberPopover).queryByRole("button", { name: "Delete tag Print" }) === null).toBe(true);
  });

  test("relations create inline subtasks inheriting project and channel, toggle completion, and show both Blocked by and Blocks", async () => {
    const server = newServer();
    const first = server.work.issues.find((i) => i.number === 1);
    const second = server.work.issues.find((i) => i.number === 2);
    if (first === undefined || second === undefined) throw new Error("Expected seeded issues");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";
    first.channelId = "ch_general";
    // Make #1 block #2 so we verify the `Blocks` direction directly as well.
    server.work.extras.blocks.push({ blockerId: first.id, blockedId: second.id });

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const related = screen.getByRole("region", { name: "Related" });

    // `Blocks` direction is displayed with navigable link.
    const blocksLink = within(related).getByRole("link", { name: /#2 Draft the release notes/ });
    expect(blocksLink.getAttribute("href")).toBe("/workspace/workspace_birchwood/issues/2");
    expect(within(related).getByText("Blocks")).toBeDefined();

    // Quick-add subtask inline: inherits projectId and channelId from parent #1.
    const subInput = within(related).getByRole("textbox", { name: "New subtask title" });
    await app.user.type(subInput, "Confirm gloss finish{Enter}");
    const subLink = await within(related).findByRole("link", { name: /#4 Confirm gloss finish/ });
    expect(subLink.getAttribute("href")).toBe("/workspace/workspace_birchwood/issues/4");
    const createdSub = server.work.issues.find((i) => i.number === 4);
    expect(createdSub?.projectId).toBe("prj_catalogue");
    expect(createdSub?.channelId).toBe("ch_general");

    // Toggle subtask done inline.
    const subCheck = within(related).getByRole("checkbox", { name: "Mark #4 Confirm gloss finish as done" });
    await app.user.click(subCheck);
    await waitFor(() => expect(server.work.issues.find((i) => i.number === 4)?.status).toBe("done"));
  });

  test("archiving and restoring a task toggles the archived banner and archivedAt", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Archive task" }));
    expect(await screen.findByText("This task is archived.")).toBeDefined();
    expect(app.server.work.issues[0]?.archivedAt).not.toBeNull();

    await app.user.click(screen.getByRole("button", { name: "Restore task" }));
    await waitFor(() => expect(screen.queryByText("This task is archived.") === null).toBe(true));
    expect(app.server.work.issues[0]?.archivedAt).toBeNull();
  });

  test("Delegation & AI drawer supports sector delegation and shows D4 notice for private project tasks", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const first = server.work.issues.find((i) => i.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // Open Delegation & AI drawer on a private project task.
    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    // D4: clear notice instead of agent handoff controls.
    expect(
      await screen.findByText(
        "This task belongs to a private project. AI agents cannot access or be delegated to private project tasks.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Suggest a triage" }) === null).toBe(true);

    // Sector delegation works via delegatedSectorId.
    await chooseOption(app, screen.getByRole("combobox", { name: "Delegated sector" }), "Print room");
    await waitFor(() => expect(server.work.issues[0]?.delegatedSectorId).toBe("sec_print"));
    expect(await screen.findByText("Sector: Print room")).toBeDefined();
  });

  test("S1: delayed private project membership keeps viewer read-only before and after resolution", async () => {
    const server = newServer();
    const first = server.work.issues.find((i) => i.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });
    const heldMembers = server.hold("listProjectMembers");

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // While listProjectMembers is still pending: fail closed on editing, comments, checklists, tags and AI.
    expect(screen.queryByRole("button", { name: "Edit title" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Edit description" }) === null).toBe(true);
    expect(screen.getByRole("combobox", { name: "Priority" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Add checklist" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Manage tags" }) === null).toBe(true);

    // Delegation & AI drawer on a private project never offers Hand to Scout even while members load.
    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(
      await screen.findByText(
        "This task belongs to a private project. AI agents cannot access or be delegated to private project tasks.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);

    // Release membership (viewer): all editing and commenting stays disabled.
    await act(async () => heldMembers.release());
    await waitFor(() => expect(server.calls.some((call) => call.method === "listProjectMembers")).toBe(true));
    expect(screen.queryByRole("button", { name: "Edit title" }) === null).toBe(true);
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Add checklist" }) === null).toBe(true);
  });

  test("S1: 503 on listProjects or getProject for a private project never offers Hand to Scout and offers Retry", async () => {
    // 1) listProjects 503: getProject still confirms privacy so D4 holds and Hand to Scout is never shown.
    const server1 = newServer();
    const issue1 = server1.work.issues.find((i) => i.number === 1);
    if (issue1 === undefined) throw new Error("Expected seeded issue #1");
    issue1.projectId = "prj_roadmap";
    issue1.columnId = "col_prj_roadmap_todo";
    server1.force("listProjects", { kind: "error", status: 503, code: "unavailable" }, 4);

    const app1 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: server1 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app1.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(
      await screen.findByText(
        "This task belongs to a private project. AI agents cannot access or be delegated to private project tasks.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);
    app1.unmount();

    // 2) getProject 503: fail closed (read-only + Retry, never offering Hand to Scout) and recover on Retry.
    const server2 = newServer();
    const issue2 = server2.work.issues.find((i) => i.number === 1);
    if (issue2 === undefined) throw new Error("Expected seeded issue #1");
    issue2.projectId = "prj_roadmap";
    issue2.columnId = "col_prj_roadmap_todo";
    server2.force("getProject", { kind: "error", status: 503, code: "unavailable" }, 4);

    const app2 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: server2 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect(await screen.findByText("Permissions for this task could not be verified")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Edit title" }) === null).toBe(true);
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);

    await app2.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);

    // Clicking Retry refetches getProject, confirms private project D4 notice, and restores admin edit access.
    const retryBtn = screen.getAllByRole("button", { name: "Retry" })[0];
    if (retryBtn === undefined) throw new Error("Expected Retry button");
    await app2.user.click(retryBtn);
    expect(
      await screen.findByText(
        "This task belongs to a private project. AI agents cannot access or be delegated to private project tasks.",
      ),
    ).toBeDefined();
    expect(await screen.findByRole("button", { name: "Edit title" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);
  });

  test("S2: projectless tasks only show workspace tags, and global + project name collisions render one toggle with scoped deletes", async () => {
    const server = newServer();
    server.work.workTags.push(
      {
        id: "wtg_global_shared",
        workspaceId: "workspace_birchwood",
        projectId: null,
        name: "UrgentPrint",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtg_cat_shared",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "UrgentPrint",
        color: "rose",
        createdAt: AT,
      },
      {
        id: "wtg_road_only",
        workspaceId: "workspace_birchwood",
        projectId: "prj_roadmap",
        name: "PrivateRoadmapTag",
        color: "violet",
        createdAt: AT,
      },
    );

    // Task #1 has projectId === null: must NOT show prj_roadmap or prj_catalogue tags.
    const app1 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app1.user.click(
      within(screen.getByRole("region", { name: "Details" })).getByRole("button", { name: "Manage tags" }),
    );
    const popover1 = await screen.findByRole("dialog", { name: "Task tags" });
    expect(await within(popover1).findByRole("button", { name: "Toggle tag UrgentPrint" })).toBeDefined();
    expect(within(popover1).queryByRole("button", { name: "Toggle tag PrivateRoadmapTag" }) === null).toBe(
      true,
    );
    app1.unmount();

    // Task #2 in prj_catalogue has both global and project tags named "UrgentPrint": one toggle, two scoped delete buttons.
    const second = server.work.issues.find((i) => i.number === 2);
    if (second === undefined) throw new Error("Expected seeded issue #2");
    second.projectId = "prj_catalogue";
    second.columnId = "col_prj_catalogue_in_progress";

    const app2 = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });
    await app2.user.click(
      within(screen.getByRole("region", { name: "Details" })).getByRole("button", { name: "Manage tags" }),
    );
    const popover2 = await screen.findByRole("dialog", { name: "Task tags" });
    expect(await within(popover2).findAllByRole("button", { name: "Toggle tag UrgentPrint" })).toHaveLength(
      1,
    );
    // S2: never show two identical icon-only trash buttons side by side; one trigger opens a menu with visible scope text.
    const deleteTriggers = within(popover2).getAllByRole("button", { name: "Delete tag UrgentPrint" });
    expect(deleteTriggers).toHaveLength(1);
    expect(within(popover2).queryByRole("button", { name: "Delete project tag UrgentPrint" }) === null).toBe(
      true,
    );
    expect(
      within(popover2).queryByRole("button", { name: "Delete workspace tag UrgentPrint" }) === null,
    ).toBe(true);
    expect(within(popover2).queryByRole("button", { name: "Toggle tag PrivateRoadmapTag" }) === null).toBe(
      true,
    );
    const deleteTrigger = deleteTriggers[0];
    if (deleteTrigger === undefined) throw new Error("Expected delete trigger button");
    await app2.user.click(deleteTrigger);
    const deleteProjectItem = await screen.findByRole("menuitem", { name: "Delete project tag UrgentPrint" });
    const deleteWorkspaceItem = screen.getByRole("menuitem", { name: "Delete workspace tag UrgentPrint" });
    expect(deleteProjectItem.textContent).toContain("Delete project tag UrgentPrint");
    expect(deleteWorkspaceItem.textContent).toContain("Delete workspace tag UrgentPrint");
    await app2.user.click(deleteProjectItem);
    await waitFor(() => {
      expect(server.work.workTags.some((tag) => tag.id === "wtg_cat_shared")).toBe(false);
      expect(server.work.workTags.some((tag) => tag.id === "wtg_global_shared")).toBe(true);
    });
  });

  test("S3: creating a tag while applying, removing, and remotely updating labels preserves all live labels", async () => {
    const server = newServer();
    const first = server.work.issues.find((i) => i.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.labels = ["Keep", "Drop"];
    server.work.workTags.push(
      {
        id: "wtg_a",
        workspaceId: "workspace_birchwood",
        projectId: null,
        name: "A",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtg_keep",
        workspaceId: "workspace_birchwood",
        projectId: null,
        name: "Keep",
        color: "moss",
        createdAt: AT,
      },
      {
        id: "wtg_drop",
        workspaceId: "workspace_birchwood",
        projectId: null,
        name: "Drop",
        color: "clay",
        createdAt: AT,
      },
    );

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details = screen.getByRole("region", { name: "Details" });
    await app.user.click(within(details).getByRole("button", { name: "Manage tags" }));
    const popover = await screen.findByRole("dialog", { name: "Task tags" });

    // Hold createWorkTag("B").
    const heldCreate = server.hold("createWorkTag");
    const filter = within(popover).getByRole("textbox", { name: "Filter tags" });
    await app.user.type(filter, "B");
    await app.user.click(within(popover).getByRole("button", { name: "Create “B”" }));

    // While "B" is in-flight: apply "A", remove "Drop", and simulate a remote label "Remote".
    await app.user.clear(filter);
    await app.user.click(within(popover).getByRole("button", { name: "Toggle tag A" }));
    await waitFor(() => expect(first.labels).toEqual(["Keep", "Drop", "A"]));

    await app.user.click(within(popover).getByRole("button", { name: "Toggle tag Drop" }));
    await waitFor(() => expect(first.labels).toEqual(["Keep", "A"]));

    // Remote actor adds "Remote" on the server before "B" resolves.
    first.labels = [...first.labels, "Remote"];

    // Release createWorkTag("B"): final labels must preserve A, Keep, Remote and append B (without resurrecting Drop).
    await act(async () => heldCreate.release());
    await waitFor(() => expect(first.labels).toEqual(["Keep", "A", "Remote", "B"]));
  });

  test("S4: regular editor in a workspace/sector project does not see project tag delete button", async () => {
    const server = newServer();
    const first = server.work.issues.find((i) => i.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";
    server.work.workTags.push({
      id: "wtg_cat_only",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "CatalogueTag",
      color: "moss",
      createdAt: AT,
    });

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app.user.click(
      within(screen.getByRole("region", { name: "Details" })).getByRole("button", { name: "Manage tags" }),
    );
    const popover = await screen.findByRole("dialog", { name: "Task tags" });
    expect(await within(popover).findByRole("button", { name: "Toggle tag CatalogueTag" })).toBeDefined();
    expect(within(popover).queryByRole("button", { name: "Delete tag CatalogueTag" }) === null).toBe(true);
  });

  test("S5: subtasks preserve server ordering even when an earlier subtask is archived and omitted from listIssues", async () => {
    const server = newServer();
    const parent = server.work.issues.find((i) => i.number === 1);
    const subArchived = server.work.issues.find((i) => i.number === 2);
    const subActive = server.work.issues.find((i) => i.number === 3);
    if (parent === undefined || subArchived === undefined || subActive === undefined) {
      throw new Error("Expected seeded issues #1, #2, #3");
    }
    subArchived.subtaskPosition = 10;
    subArchived.archivedAt = AT;
    subActive.subtaskPosition = 20;
    server.work.extras.parents.set(subArchived.id, parent.id);
    server.work.extras.parents.set(subActive.id, parent.id);

    await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const related = screen.getByRole("region", { name: "Related" });
    const links = within(related)
      .getAllByRole("link")
      .map((link) => link.textContent?.trim() ?? "");
    expect(links).toEqual(["#2 Draft the release notes", "#3 Archive the old invoices"]);
  });

  test("S6: checklist drafts survive A -> B -> A switching, remote dueDate updates, and 403 errors on rename", async () => {
    const server = newServer();
    const issueA = server.work.issues.find((i) => i.number === 1);
    if (issueA === undefined) throw new Error("Expected seeded issue #1");
    server.work.checklists.push({
      id: "ichk_s6",
      workspaceId: "workspace_birchwood",
      issueId: issueA.id,
      title: "Pre-press",
      position: 0,
      createdAt: AT,
      updatedAt: AT,
      items: [
        {
          id: "ichi_1",
          checklistId: "ichk_s6",
          title: "Check ink",
          done: false,
          assigneeId: null,
          dueDate: "2026-11-10",
          position: 0,
          createdAt: AT,
          updatedAt: AT,
        },
        {
          id: "ichi_2",
          checklistId: "ichk_s6",
          title: "Verify paper",
          done: false,
          assigneeId: null,
          dueDate: "2026-11-12",
          position: 1,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
    });

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const checklistsA = () => screen.getByRole("region", { name: "Checklists" });
    expect(await within(checklistsA()).findByText("Pre-press")).toBeDefined();

    // Start editing checklist title and Check ink's dueDate locally (unsaved).
    await app.user.click(within(checklistsA()).getByRole("button", { name: "Rename Pre-press" }));
    const renameInput = within(checklistsA()).getByRole("textbox", { name: "Checklist name" });
    await app.user.clear(renameInput);
    await app.user.type(renameInput, "Press v2");
    const inkDue = within(checklistsA()).getByLabelText("Due date for Check ink") as HTMLInputElement;
    fireEvent.change(inkDue, { target: { value: "2026-12-20" } });

    // Switch A -> B -> A: drafts must survive intact.
    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("2") });
    });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });
    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("1") });
    });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const returnedRename = (await within(checklistsA()).findByRole("textbox", {
      name: "Checklist name",
    })) as HTMLInputElement;
    expect(returnedRename.value).toBe("Press v2");
    const returnedInkDue = within(checklistsA()).getByLabelText("Due date for Check ink") as HTMLInputElement;
    expect(returnedInkDue.value).toBe("2026-12-20");

    // Remote update changes dueDate on both items: Check ink keeps local draft, untouched Verify paper syncs.
    const checklist = server.work.checklists[0];
    const item0 = checklist?.items[0];
    const item1 = checklist?.items[1];
    if (item0 === undefined || item1 === undefined) throw new Error("Expected seeded checklist items");
    item0.dueDate = "2026-12-05";
    item1.dueDate = "2026-12-09";
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(
        (within(checklistsA()).getByLabelText("Due date for Verify paper") as HTMLInputElement).value,
      ).toBe("2026-12-09"),
    );
    expect((within(checklistsA()).getByLabelText("Due date for Check ink") as HTMLInputElement).value).toBe(
      "2026-12-20",
    );

    // 403 on updateIssueChecklist must keep rename editor open with typed draft and error visible.
    server.force("updateIssueChecklist", { kind: "error", status: 403, code: "forbidden" }, 1);
    await app.user.click(within(checklistsA()).getByRole("button", { name: "Save" }));
    expect(await within(checklistsA()).findByRole("alert")).toBeDefined();
    expect(
      (within(checklistsA()).getByRole("textbox", { name: "Checklist name" }) as HTMLInputElement).value,
    ).toBe("Press v2");
  });

  test("S7: task at 20-tag limit warns, disables adding/creating, and keeps removing enabled", async () => {
    const server = newServer();
    const first = server.work.issues.find((i) => i.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    const twenty = Array.from({ length: 20 }, (_, index) => `Tag ${index + 1}`);
    first.labels = [...twenty];
    for (const [index, name] of [...twenty, "Tag 21"].entries()) {
      server.work.workTags.push({
        id: `wtg_lim_${index + 1}`,
        workspaceId: "workspace_birchwood",
        projectId: null,
        name,
        color: "cobalt",
        createdAt: AT,
      });
    }

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details = screen.getByRole("region", { name: "Details" });

    // Remove button on existing chip stays enabled.
    expect(within(details).getByRole("button", { name: "Remove tag Tag 1" }).hasAttribute("disabled")).toBe(
      false,
    );

    await app.user.click(within(details).getByRole("button", { name: "Manage tags" }));
    const popover = await screen.findByRole("dialog", { name: "Task tags" });
    expect(
      await within(popover).findByText("This task reached the limit of 20 tags. Remove one to add another."),
    ).toBeDefined();
    // Unapplied tag toggle is disabled; already-applied tag toggle stays enabled for removal.
    expect(within(popover).getByRole("button", { name: "Toggle tag Tag 21" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(within(popover).getByRole("button", { name: "Toggle tag Tag 1" }).hasAttribute("disabled")).toBe(
      false,
    );

    // Inline create-and-apply is disabled at the 20-tag limit.
    const filter = within(popover).getByRole("textbox", { name: "Filter tags" });
    await app.user.type(filter, "BrandNew");
    expect(within(popover).getByRole("button", { name: "Create “BrandNew”" }).hasAttribute("disabled")).toBe(
      true,
    );

    // Removing one tag brings count to 19, clears the limit notice, and re-enables Tag 21.
    await app.user.clear(filter);
    await app.user.click(within(popover).getByRole("button", { name: "Toggle tag Tag 1" }));
    await waitFor(() => expect(first.labels).toHaveLength(19));
    await waitFor(() =>
      expect(
        within(popover).queryByText("This task reached the limit of 20 tags. Remove one to add another.") ===
          null,
      ).toBe(true),
    );
    expect(within(popover).getByRole("button", { name: "Toggle tag Tag 21" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  test("S1 (revalidation): 503 on getProject or listProjectMembers overrides cached data, closes open editors, blocks AI, and recovers on Retry", async () => {
    // 1) Open title editor in prj_catalogue -> 503 on getProject revalidation -> closes editor, blocks AI/tags/comment, shows Retry.
    const server1 = newServer();
    const issue1 = server1.work.issues.find((i) => i.number === 1);
    if (issue1 === undefined) throw new Error("Expected seeded issue #1");
    issue1.projectId = "prj_catalogue";
    issue1.columnId = "col_prj_catalogue_todo";

    const app1 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: server1 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app1.user.click(await screen.findByRole("button", { name: "Edit title" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();

    server1.force("getProject", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app1.runtime.queryClient.invalidateQueries();
    });

    expect(await screen.findByText("Permissions for this task could not be verified")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Edit title" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Manage tags" }) === null).toBe(true);
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
    await app1.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(screen.queryByRole("button", { name: "Hand to Scout" }) === null).toBe(true);

    // Retry recovers getProject and restores editing, commenting, tags, and AI.
    const retry1 = screen.getAllByRole("button", { name: "Retry" })[0];
    if (retry1 === undefined) throw new Error("Expected Retry button");
    await app1.user.click(retry1);
    expect(await screen.findByRole("button", { name: "Edit title" })).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
    expect(await screen.findByRole("button", { name: "Hand to Scout" })).toBeDefined();
    app1.unmount();

    // 2) Iris as editor in private prj_roadmap with open title editor -> 503 on listProjectMembers -> locks editing/comments until Retry.
    const server2 = newServer();
    const issue2 = server2.work.issues.find((i) => i.number === 1);
    if (issue2 === undefined) throw new Error("Expected seeded issue #1");
    issue2.projectId = "prj_roadmap";
    issue2.columnId = "col_prj_roadmap_todo";
    server2.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });

    const app2 = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server: server2 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app2.user.click(await screen.findByRole("button", { name: "Edit title" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();

    server2.force("listProjectMembers", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app2.runtime.queryClient.invalidateQueries();
    });

    expect(await screen.findByText("Permissions for this task could not be verified")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Edit title" }) === null).toBe(true);
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);

    const retry2 = screen.getAllByRole("button", { name: "Retry" })[0];
    if (retry2 === undefined) throw new Error("Expected Retry button");
    await app2.user.click(retry2);
    expect(await screen.findByRole("button", { name: "Edit title" })).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
  });

  test("S3 (concurrency): explicit click intent skips PATCH when remote already applied tag, and refetch preserves remote tag added after PATCH", async () => {
    // 1) Clicking unapplied "A" after another person already applied "A" + "Remote" does NOT remove "A".
    const server1 = newServer();
    const issue1 = server1.work.issues.find((i) => i.number === 1);
    if (issue1 === undefined) throw new Error("Expected seeded issue #1");
    issue1.labels = [];
    server1.work.workTags.push({
      id: "wtg_a_r2",
      workspaceId: "workspace_birchwood",
      projectId: null,
      name: "A",
      color: "cobalt",
      createdAt: AT,
    });

    const app1 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: server1 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details1 = screen.getByRole("region", { name: "Details" });
    await app1.user.click(within(details1).getByRole("button", { name: "Manage tags" }));
    const popover1 = await screen.findByRole("dialog", { name: "Task tags" });
    const toggleA1 = await within(popover1).findByRole("button", { name: "Toggle tag A" });
    expect(toggleA1.getAttribute("aria-pressed")).toBe("false");

    // Remote user adds A and Remote before Ana's click reaches the server.
    issue1.labels = ["A", "Remote"];
    await app1.user.click(toggleA1);
    await waitFor(() => expect(within(details1).getByText("Remote")).toBeDefined());
    expect(issue1.labels).toEqual(["A", "Remote"]);
    expect(server1.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
    app1.unmount();

    // 2) Remote user adds "Remote" right after PATCH("A") returns and before getIssueBySeq refetch completes:
    // cache and screen must end with ["A", "Remote"], never overwritten by the older PATCH response ["A"].
    const server2 = newServer();
    const issue2 = server2.work.issues.find((i) => i.number === 1);
    if (issue2 === undefined) throw new Error("Expected seeded issue #1");
    issue2.labels = [];
    server2.work.workTags.push({
      id: "wtg_a_r2_b",
      workspaceId: "workspace_birchwood",
      projectId: null,
      name: "A",
      color: "cobalt",
      createdAt: AT,
    });
    const baseFetch = server2.fetch.bind(server2);
    let injectedRemote = false;
    server2.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        const parsed = new URL(url, "http://vanr.test");
        if ((init?.method ?? "GET") === "PATCH" && parsed.pathname.includes("/issues/") && !injectedRemote) {
          injectedRemote = true;
          issue2.labels = [...issue2.labels, "Remote"];
        }
        return response;
      };
    };

    const app2 = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: server2 });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const details2 = screen.getByRole("region", { name: "Details" });
    await app2.user.click(within(details2).getByRole("button", { name: "Manage tags" }));
    const popover2 = await screen.findByRole("dialog", { name: "Task tags" });
    await app2.user.click(await within(popover2).findByRole("button", { name: "Toggle tag A" }));

    expect(await within(details2).findByText("Remote")).toBeDefined();
    expect(within(details2).getByText("A")).toBeDefined();
    expect(issue2.labels).toEqual(["A", "Remote"]);
  });

  test("S6 (unmount & concurrency): createIssueChecklist clears draft after A -> B unmount, and simultaneous saves of 2 items clear independently", async () => {
    const server = newServer();
    const issueA = server.work.issues.find((i) => i.number === 1);
    if (issueA === undefined) throw new Error("Expected seeded issue #1");
    server.work.checklists.push({
      id: "ichk_s6_r2",
      workspaceId: "workspace_birchwood",
      issueId: issueA.id,
      title: "Press checks",
      position: 0,
      createdAt: AT,
      updatedAt: AT,
      items: [
        {
          id: "ichi_r2_1",
          checklistId: "ichk_s6_r2",
          title: "Check ink",
          done: false,
          assigneeId: null,
          dueDate: "2026-11-10",
          position: 0,
          createdAt: AT,
          updatedAt: AT,
        },
        {
          id: "ichi_r2_2",
          checklistId: "ichk_s6_r2",
          title: "Verify paper",
          done: false,
          assigneeId: null,
          dueDate: "2026-11-12",
          position: 1,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
    });

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const checklistsA = () => screen.getByRole("region", { name: "Checklists" });
    expect(await within(checklistsA()).findByText("Press checks")).toBeDefined();

    // 1) Hold createIssueChecklist on A, navigate to B, release success while unmounted, return to A -> form stays closed.
    await app.user.click(within(checklistsA()).getByRole("button", { name: "Add checklist" }));
    const createInput = within(checklistsA()).getByRole("textbox", { name: "Checklist name" });
    const heldCreate = server.hold("createIssueChecklist");
    await app.user.type(createInput, "My list{Enter}");

    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("2") });
    });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });

    await act(async () => heldCreate.release());
    await waitFor(() => expect(server.work.checklists.some((c) => c.title === "My list")).toBe(true));

    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("1") });
    });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect(await within(checklistsA()).findByText("My list")).toBeDefined();
    expect(within(checklistsA()).queryByRole("textbox", { name: "Checklist name" }) === null).toBe(true);

    // 2) Simultaneous saves of two distinct items sharing updateIssueChecklistItem clear both drafts independently.
    const heldItems = server.hold("updateIssueChecklistItem");
    const inkDue = within(checklistsA()).getByLabelText("Due date for Check ink") as HTMLInputElement;
    fireEvent.change(inkDue, { target: { value: "2026-12-21" } });
    fireEvent.blur(inkDue);

    const paperDue = within(checklistsA()).getByLabelText("Due date for Verify paper") as HTMLInputElement;
    fireEvent.change(paperDue, { target: { value: "2026-12-22" } });
    fireEvent.blur(paperDue);

    await act(async () => heldItems.release());

    const checklist = server.work.checklists.find((c) => c.id === "ichk_s6_r2");
    await waitFor(() => {
      expect(checklist?.items.find((i) => i.id === "ichi_r2_1")?.dueDate).toBe("2026-12-21");
      expect(checklist?.items.find((i) => i.id === "ichi_r2_2")?.dueDate).toBe("2026-12-22");
    });
    await waitFor(() => {
      expect(app.runtime.drafts.read(`work.checklist.itemDue.${issueA.id}.ichk_s6_r2.ichi_r2_1`)).toBe(
        undefined,
      );
      expect(app.runtime.drafts.read(`work.checklist.itemDue.${issueA.id}.ichk_s6_r2.ichi_r2_2`)).toBe(
        undefined,
      );
    });
  });

  test("S6 (remount mid-flight): returning to A before createIssueChecklist resolves keeps submit blocked and avoids duplicate checklists", async () => {
    const server = newServer();
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const checklistsA = () => screen.getByRole("region", { name: "Checklists" });

    await app.user.click(within(checklistsA()).getByRole("button", { name: "Add checklist" }));
    const createInput = within(checklistsA()).getByRole("textbox", { name: "Checklist name" });
    const heldCreate = server.hold("createIssueChecklist");
    await app.user.type(createInput, "My list{Enter}");
    expect((createInput as HTMLInputElement).disabled).toBe(true);

    // Navigate to B and back to A BEFORE releasing the in-flight createIssueChecklist.
    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("2") });
    });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });

    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("1") });
    });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const remountedInput = within(checklistsA()).getByRole("textbox", {
      name: "Checklist name",
    }) as HTMLInputElement;
    expect(remountedInput.value).toBe("My list");
    expect(remountedInput.disabled).toBe(true);

    // Attempting to submit again while still pending must NOT send a duplicate request.
    fireEvent.submit(remountedInput.form as HTMLFormElement);
    expect(server.calls.filter((c) => c.method === "createIssueChecklist").length).toBe(1);

    await act(async () => heldCreate.release());
    expect(await within(checklistsA()).findByText("My list")).toBeDefined();
    await waitFor(() =>
      expect(within(checklistsA()).queryByRole("textbox", { name: "Checklist name" }) === null).toBe(true),
    );
    expect(server.calls.filter((c) => c.method === "createIssueChecklist").length).toBe(1);
    expect(server.work.checklists.filter((c) => c.title === "My list").length).toBe(1);

    // Also verify createIssueChecklistItem error (403) after A -> B -> A remount reactively unlocks input for correction & retry.
    const itemInputBefore = within(checklistsA()).getByRole("textbox", {
      name: "Add item to My list",
    }) as HTMLInputElement;
    server.force("createIssueChecklistItem", { kind: "error", status: 403, code: "forbidden" }, 1);
    const heldItem = server.hold("createIssueChecklistItem");
    await app.user.type(itemInputBefore, "Test{Enter}");
    expect(itemInputBefore.disabled).toBe(true);

    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("2") });
    });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });

    await act(async () => {
      await app.runtime.router.navigate({ to: issuePage("1") });
    });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const remountedItemInput = (await within(checklistsA()).findByRole("textbox", {
      name: "Add item to My list",
    })) as HTMLInputElement;
    expect(remountedItemInput.value).toBe("Test");
    expect(remountedItemInput.disabled).toBe(true);

    await act(async () => heldItem.release());

    await waitFor(() => expect(remountedItemInput.disabled).toBe(false));
    await app.user.type(remountedItemInput, " corrected{Enter}");
    expect(await within(checklistsA()).findByText("Test corrected")).toBeDefined();
  });
});
