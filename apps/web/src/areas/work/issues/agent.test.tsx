// The agent's side of an issue and the organising of many: delegating starts a session, who reads it and
// what they don't (the spend), sub-issues and blockers, criteria with evidence and a check, triage, a saved
// view whose filter is an OR, the board's peek from the keyboard and "My sessions".
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import { newJar } from "../../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp, TEST_NOW } from "../../../../test/app.tsx";

const ISSUES = "/workspace/workspace_birchwood/issues";
const issuePage = (number: string) => `${ISSUES}/${number}`;

function said(fields: Pick<Message, "id" | "body"> & Partial<Message>): Message {
  return {
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_jonas" },
    channelId: "ch_general",
    clientId: null,
    createdAt: TEST_NOW.toISOString(),
    editedAt: null,
    memories: [],
    meta: {},
    reactions: [],
    receipts: { claimedBy: [], handled: [], viewedBy: [] },
    replyCount: 0,
    runId: null,
    threadId: null,
    usage: null,
    ...fields,
  };
}

describe("an issue's agent", () => {
  test("delegating starts the agent's session, and the timeline says who handed it over", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "#1 Reprint the spring catalogue" });
    await chooseOption(app, screen.getByRole("combobox", { name: "Delegated to" }), "Scout (@scout)");
    const session = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(session).findByText("Working")).toBeDefined();
    expect(within(session).getByText(/Delegated · .* · spent \$0\.02/)).toBeDefined();
    expect(within(session).getByText("Reading the issue and its criteria.")).toBeDefined();
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(await within(activity).findByText(/Ana Beatriz Souza delegated it to Scout/)).toBeDefined();
    expect(app.server.work.issues[0]?.assignee).toEqual({ type: "person", id: "usr_jonas" });
  });

  test("a member reads the session but not what it spent, nor what the agent did in a conversation they don't read", async () => {
    await renderApp({ path: issuePage("2"), signedInAs: "usr_iris" });
    const session = await screen.findByRole("region", { name: "Agent session" });
    expect(within(session).getByText("Working")).toBeDefined();
    expect(within(session).queryByText(/spent/) === null).toBe(true);
    expect(within(session).getByText("Reading last month's changes.")).toBeDefined();
  });

  test("a delegation limit is saved with the delegate and its session reads it", async () => {
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "Add a delegation limit" }));
    await app.user.type(screen.getByRole("textbox", { name: "Objective" }), "Notes for 3.2 out by Friday");
    await app.user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(app.server.work.issues[1]?.delegation).toEqual({ objective: "Notes for 3.2 out by Friday" }),
    );
    expect(await screen.findByRole("button", { name: "Edit the delegation limit" })).toBeDefined();
  });
});

describe("related issues and criteria", () => {
  test("a blocker kept to another channel shows in the timeline without its number", async () => {
    const server = newServer();
    const [one, two] = server.work.issues;
    if (one === undefined || two === undefined) throw new Error("no seed issues");
    one.channelId = null;
    two.channelId = "ch_print";
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    const related = await screen.findByRole("region", { name: "Related issues" });
    await chooseOption(
      app,
      within(related).getByRole("combobox", { name: "Blocked by…" }),
      "#2 Draft the release notes",
    );
    await app.user.click(within(related).getByRole("button", { name: "Add" }));
    await within(related).findByRole("link", { name: /#2 Draft the release notes/ });
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(await within(activity).findAllByText(/marked it blocked by a private issue/)).toHaveLength(1);
    expect(within(activity).queryByText(/blocked by #2/) === null).toBe(true);
  });

  test("a sub-issue made from the issue, a blocker picked and taken off, and the criteria edited", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const related = await screen.findByRole("region", { name: "Related issues" });
    await app.user.click(within(related).getByRole("button", { name: "Add a sub-issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New sub-issue of #1" });
    await app.user.type(within(dialog).getByRole("textbox", { name: /Title/ }), "Ask for paper quotes");
    await app.user.click(within(dialog).getByRole("button", { name: "Create issue" }));
    expect(await within(related).findByRole("link", { name: /#4 Ask for paper quotes/ })).toBeDefined();

    await chooseOption(
      app,
      within(related).getByRole("combobox", { name: "Blocked by…" }),
      "#2 Draft the release notes",
    );
    await app.user.click(within(related).getByRole("button", { name: "Add" }));
    expect(await within(related).findByRole("link", { name: /#2 Draft the release notes/ })).toBeDefined();
    await app.user.click(within(related).getByRole("button", { name: "#2 no longer blocks it" }));
    expect(await within(related).findByText("Nothing blocks it.")).toBeDefined();

    const criteria = screen.getByRole("region", { name: "Acceptance criteria" });
    await app.user.click(within(criteria).getByRole("button", { name: "Edit the criteria" }));
    const second = within(criteria).getByRole("textbox", { name: "Criterion 2" });
    await app.user.clear(second);
    await app.user.type(second, "Paper ordered and paid");
    await app.user.click(within(criteria).getByRole("button", { name: "Save" }));
    expect(await within(criteria).findByRole("checkbox", { name: "Paper ordered and paid" })).toBeDefined();
    // The one kept keeps its mark.
    expect(
      within(criteria).getByRole("checkbox", { name: "Proofs approved" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("the criteria editor holds still while its save is on its way", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const criteria = await screen.findByRole("region", { name: "Acceptance criteria" });
    await app.user.click(within(criteria).getByRole("button", { name: "Edit the criteria" }));
    const held = app.server.hold("setIssueCriteria");
    await app.user.click(within(criteria).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        [
          within(criteria).getByRole("textbox", { name: "Criterion 1" }),
          within(criteria).getByRole("button", { name: "Remove criterion 1" }),
          within(criteria).getByRole("button", { name: "Add a criterion" }),
          within(criteria).getByRole("button", { name: "Cancel" }),
        ].map((control) => control.hasAttribute("disabled")),
      ).toEqual([true, true, true, true]),
    );
    held.release();
    expect(await within(criteria).findByRole("button", { name: "Edit the criteria" })).toBeDefined();
  });

  test("the sessions that did not load say so, even on an issue with no agent now", async () => {
    const server = newServer();
    server.force("listIssueSessions", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    const panel = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(panel).findByText("The sessions could not be loaded")).toBeDefined();
    await app.user.click(within(panel).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Agent session" }) === null).toBe(true));
  });

  test("evidence on a criterion, then an agent checks the criteria against it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const criteria = await screen.findByRole("region", { name: "Acceptance criteria" });
    const [, paper] = within(criteria).getAllByRole("button", { name: "Evidence" });
    if (paper === undefined) throw new Error("no evidence button");
    await app.user.click(paper);
    const dialog = await screen.findByRole("dialog", { name: "Evidence of “Paper ordered”" });
    await app.user.click(within(dialog).getByRole("button", { name: "Add evidence" }));
    await app.user.type(within(dialog).getByRole("textbox", { name: "https://…" }), "javascript:alert(1)");
    expect(within(dialog).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    const link = within(dialog).getByRole("textbox", { name: "https://…" });
    await app.user.clear(link);
    await app.user.type(link, "https://paper.example/order/88");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(criteria).findByRole("button", { name: "1 piece of evidence" })).toBeDefined();

    fireEvent.click(within(criteria).getByText("Check the criteria", { selector: "summary" }));
    await app.user.click(within(criteria).getByRole("button", { name: "Check the criteria" }));
    expect(await within(criteria).findByText("The evidence shows it.")).toBeDefined();
    expect(within(criteria).getByText("No evidence yet.")).toBeDefined();
    await waitFor(() =>
      expect(app.server.work.issues[0]?.criteria.find((c) => c.text === "Paper ordered")?.done).toBe(true),
    );
  });

  test("triage: the suggestion with its reason, applied without the part unpicked", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const triage = await screen.findByRole("region", { name: "Triage" });
    await app.user.click(within(triage).getByRole("button", { name: "Suggest" }));
    expect(await within(triage).findByText("Nothing in the text asks for hurry.")).toBeDefined();
    await app.user.click(within(triage).getByRole("checkbox", { name: "Labels: triaged" }));
    await app.user.click(within(triage).getByRole("button", { name: "Apply what's picked" }));
    await waitFor(() => expect(app.server.work.issues[0]?.triage?.state).toBe("accepted"));
    expect(app.server.work.issues[0]?.priority).toBe("medium");
    expect(app.server.work.issues[0]?.labels).toEqual([]);
    expect(app.server.work.issues[0]?.delegate).toEqual({ type: "agent", id: "agt_ledger" });
    expect(await within(triage).findByText("The last suggestion was accepted.")).toBeDefined();
  });
});

describe("organising many issues", () => {
  const lane = (name: RegExp) => screen.getByRole("region", { name });
  const titles = () =>
    screen
      .getAllByRole("region", { name: /cards$/ })
      .flatMap((region) => within(region).queryAllByRole("listitem"))
      .map((item) => within(item).getAllByRole("link")[0]?.textContent);

  test("a saved view whose filter is an OR narrows the board and stays in the list of views", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    await app.user.click(screen.getByRole("button", { name: "Filter" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter" });
    await app.user.click(within(dialog).getByRole("button", { name: "Any of these" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Add a rule" }));
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "What" }), "Priority");
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Value" }), "High");
    await app.user.click(within(dialog).getByRole("button", { name: "Add a rule" }));
    await chooseOption(
      app,
      within(dialog).getAllByRole("combobox", { name: "What" })[1] as HTMLElement,
      "Title",
    );
    // A text key starts on "contains".
    expect(within(dialog).getAllByRole("combobox", { name: "How" })[1]?.textContent).toContain("contains");
    await app.user.type(within(dialog).getByRole("textbox", { name: "Value" }), "release");
    await app.user.type(within(dialog).getByRole("textbox", { name: "Save as a view" }), "Hot or notes");
    await app.user.click(within(dialog).getByRole("button", { name: "Save the view" }));
    expect(await screen.findByText("“Hot or notes” saved")).toBeDefined();
    expect(titles().sort()).toEqual(["Draft the release notes", "Reprint the spring catalogue"]);
    expect(app.server.work.extras.views.map((view) => [view.name, view.filter.match])).toEqual([
      ["Hot or notes", "any"],
    ]);
    expect(screen.getByRole("button", { name: "Filter (2)" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Clear" }));
    expect(within(lane(/^Done/)).getAllByRole("listitem")).toHaveLength(1);
  });

  test("the keyboard: j selects, Space peeks beside the board, Escape closes it, ? lists the shortcuts", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    act(() => {
      fireEvent.keyDown(window, { key: "j" });
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: " " });
    });
    const peek = await screen.findByRole("complementary", { name: "Issue open beside the board" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "#1 Reprint the spring catalogue" }),
    ).toBeDefined();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Issue open beside the board" }) === null).toBe(
        true,
      ),
    );
    act(() => {
      fireEvent.keyDown(window, { key: "?" });
    });
    expect(await screen.findByRole("dialog", { name: "Board shortcuts" })).toBeDefined();
    await app.user.keyboard("{Escape}");
  });

  test("a saved view stays picked after a look at “My sessions”", async () => {
    const server = newServer();
    server.work.extras.views.push({
      id: "iview_hot",
      workspaceId: "workspace_birchwood",
      createdAt: TEST_NOW.toISOString(),
      createdBy: "usr_ana",
      filter: { match: "all", rules: [{ key: "priority", op: "is", value: "high" }] },
      name: "Hot ones",
      shared: false,
      updatedAt: TEST_NOW.toISOString(),
    });
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await chooseOption(app, screen.getByRole("combobox", { name: "Saved view" }), "Hot ones");
    await app.user.click(screen.getByRole("tab", { name: "My sessions" }));
    await screen.findByRole("region", { name: "Under way" });
    await app.user.click(screen.getByRole("tab", { name: "Board" }));
    expect(screen.getByRole("combobox", { name: "Saved view" }).textContent).toContain("Hot ones");
    expect(screen.getByRole("button", { name: "Filter (1)" })).toBeDefined();
  });

  test("a number in a rule keeps what is typed: a minus first, then a decimal point", async () => {
    const server = newServer();
    server.work.extras.fields.push({
      id: "ifld_pts",
      workspaceId: "workspace_birchwood",
      kind: "number",
      name: "Points",
      options: [],
    });
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await app.user.click(screen.getByRole("button", { name: "Filter" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter" });
    await app.user.click(within(dialog).getByRole("button", { name: "Add a rule" }));
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "What" }), "Points");
    const value = within(dialog).getByRole("textbox", { name: "Value" }) as HTMLInputElement;
    await app.user.type(value, "-1.5");
    expect(value.value).toBe("-1.5");
    await app.user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(await screen.findByRole("button", { name: "Filter (1)" })).toBeDefined();
  });

  test("the cap on rules counts the whole filter: a group can't add one past it", async () => {
    const server = newServer();
    const rule = { key: "title", op: "contains", value: "x" } as const;
    server.work.extras.views.push({
      id: "iview_full",
      workspaceId: "workspace_birchwood",
      createdAt: TEST_NOW.toISOString(),
      createdBy: "usr_ana",
      filter: {
        match: "any",
        rules: [...Array.from({ length: 29 }, () => rule), { match: "all", rules: [rule] }],
      },
      name: "Full",
      shared: false,
      updatedAt: TEST_NOW.toISOString(),
    });
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await chooseOption(app, screen.getByRole("combobox", { name: "Saved view" }), "Full");
    await app.user.click(screen.getByRole("button", { name: "Filter (30)" }));
    const dialog = await screen.findByRole("dialog", { name: "Full" });
    expect(
      within(dialog)
        .getAllByRole("button", { name: /^Add a (rule|group)$/ })
        .map((button) => button.hasAttribute("disabled")),
    ).toEqual([true, true, true]);
  });

  test("the peek moved to another issue opens it fresh, without the last one's editor", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    const press = (key: string) =>
      act(async () => {
        fireEvent.keyDown(window, { key });
      });
    const peek = async (title: string) => {
      const aside = await screen.findByRole("complementary", { name: "Issue open beside the board" });
      await within(aside).findByRole("heading", { level: 2, name: title });
      return aside;
    };
    await press("j");
    await press(" ");
    await peek("#1 Reprint the spring catalogue");
    await press("j");
    await peek("#2 Draft the release notes");
    await press("k");
    const first = await peek("#1 Reprint the spring catalogue");
    await app.user.click(within(first).getByRole("button", { name: "Edit the criteria" }));
    expect(within(first).getByRole("textbox", { name: "Criterion 1" })).toBeDefined();
    await press("j");
    const second = await peek("#2 Draft the release notes");
    expect(within(second).queryByRole("textbox", { name: "Criterion 1" }) === null).toBe(true);
  });

  test("“My sessions” lists the sessions of the issues the person delegated", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("tab", { name: "My sessions" }));
    const open = await screen.findByRole("region", { name: "Under way" });
    expect(within(open).getByRole("link", { name: /#2 Draft the release notes/ })).toBeDefined();
    expect(within(open).getByText("Working")).toBeDefined();
  });

  test("an admin adds a typed field and the issue keeps a value in it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const fields = await screen.findByRole("region", { name: "Fields" });
    await app.user.click(within(fields).getByRole("button", { name: "Manage the fields" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage the fields" });
    await app.user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Supplier");
    await app.user.click(within(dialog).getByRole("button", { name: "Add the field" }));
    expect(await within(dialog).findByRole("textbox", { name: "Name of Supplier" })).toBeDefined();
    await app.user.keyboard("{Escape}");
    const supplier = await within(fields).findByRole("textbox", { name: "Supplier" });
    await app.user.type(supplier, "Hartley Mills");
    await app.user.tab();
    const id = app.server.work.extras.fields[0]?.id ?? "";
    await waitFor(() => expect(app.server.work.issues[0]?.fields[id]).toBe("Hartley Mills"));
  });

  test("renaming a select's option keeps it, and the issues keep their value in it", async () => {
    const server = newServer();
    server.work.extras.fields.push({
      id: "ifld_size",
      workspaceId: "workspace_birchwood",
      kind: "select",
      name: "Size",
      options: [
        { id: "opt_s", label: "Small" },
        { id: "opt_m", label: "Medium" },
      ],
    });
    const first = server.work.issues[0];
    if (first === undefined) throw new Error("no issue");
    first.fields = { ifld_size: "opt_m" };
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    const fields = await screen.findByRole("region", { name: "Fields" });
    await app.user.click(within(fields).getByRole("button", { name: "Manage the fields" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage the fields" });
    const options = within(dialog).getByRole("textbox", { name: "Options of Size" });
    await app.user.clear(options);
    await app.user.type(options, "Small, Normal, Large");
    await app.user.tab();
    await waitFor(() =>
      expect(app.server.work.extras.fields[0]?.options.map((option) => option.label)).toEqual([
        "Small",
        "Normal",
        "Large",
      ]),
    );
    const [small, normal] = app.server.work.extras.fields[0]?.options ?? [];
    expect([small?.id, normal?.id]).toEqual(["opt_s", "opt_m"]);
    expect(app.server.work.issues[0]?.fields.ifld_size).toBe("opt_m");
  });
});

describe("an issue from a conversation", () => {
  test("the agent drafts it from the thread, and the person reviews it before it is made", async () => {
    const server = newServer();
    server.state.messages.push(
      said({ id: "msg_root", body: "Restock the matte card", replyCount: 1 }),
      said({ id: "msg_reply", body: "- 500 sheets in stock", threadId: "msg_root" }),
    );
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_general",
      signedInAs: "usr_ana",
      server,
    });
    const item = (await screen.findByText("Restock the matte card")).closest("article");
    if (item === null) throw new Error("no message");
    await app.user.click(within(item).getByRole("button", { name: "Draft an issue with AI" }));
    const ask = await screen.findByRole("dialog", { name: "Draft an issue with AI" });
    await app.user.click(within(ask).getByRole("button", { name: "Write the draft" }));
    const review = await screen.findByRole("dialog", { name: "New issue" });
    expect((within(review).getByRole("textbox", { name: /Title/ }) as HTMLInputElement).value).toBe(
      "Restock the matte card",
    );
    expect(app.server.work.issues).toHaveLength(3);
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByRole("heading", { level: 1, name: "#4 Restock the matte card" })).toBeDefined();
    expect(app.server.work.issues[3]?.criteria.map((criterion) => criterion.text)).toEqual([
      "500 sheets in stock",
    ]);
  });

  test("an issue drafted from a private channel is born in it, and stays out of sight of who isn't in it", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "ch_board",
      workspaceId: "workspace_birchwood",
      name: "board-room",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: TEST_NOW.toISOString(),
      memberIds: ["usr_ana"],
    });
    server.state.messages.push(
      said({ id: "msg_root", body: "Renegotiate the paper contract", channelId: "ch_board", replyCount: 1 }),
      said({ id: "msg_reply", body: "* Ask two suppliers", channelId: "ch_board", threadId: "msg_root" }),
    );
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_board",
      signedInAs: "usr_ana",
      server,
    });
    const item = (await screen.findByText("Renegotiate the paper contract")).closest("article");
    if (item === null) throw new Error("no message");
    await app.user.click(within(item).getByRole("button", { name: "Draft an issue with AI" }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Draft an issue with AI" })).getByRole("button", {
        name: "Write the draft",
      }),
    );
    const review = await screen.findByRole("dialog", { name: "New issue" });
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "#4 Renegotiate the paper contract" }),
    ).toBeDefined();
    expect(app.server.work.issues.slice(3).map((issue) => [issue.title, issue.channelId])).toEqual([
      ["Renegotiate the paper contract", "ch_board"],
      ["Ask two suppliers", "ch_board"],
    ]);
  });

  test("the columns that did not load say so, and the draft waits for them", async () => {
    const server = newServer();
    server.state.messages.push(said({ id: "msg_root", body: "Restock the matte card" }));
    server.force("listIssueColumns", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_general",
      signedInAs: "usr_ana",
      server,
    });
    const item = (await screen.findByText("Restock the matte card")).closest("article");
    if (item === null) throw new Error("no message");
    await app.user.click(within(item).getByRole("button", { name: "Draft an issue with AI" }));
    const ask = await screen.findByRole("dialog", { name: "Draft an issue with AI" });
    expect(await within(ask).findByText("The columns could not be loaded")).toBeDefined();
    expect(within(ask).getByRole("button", { name: "Write the draft" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(within(ask).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(ask).getByRole("button", { name: "Write the draft" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  });

  test("a sub-issue that fails doesn't make the issue twice when the person sends again", async () => {
    const server = newServer();
    server.state.messages.push(
      said({ id: "msg_root", body: "Restock the matte card", replyCount: 1 }),
      said({ id: "msg_reply", body: "* Ask for quotes", threadId: "msg_root" }),
    );
    server.force(
      "createIssue",
      { kind: "error", status: 503, code: "unavailable" },
      1,
      (params) => typeof params.parentId === "string",
    );
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_general",
      signedInAs: "usr_ana",
      server,
    });
    const item = (await screen.findByText("Restock the matte card")).closest("article");
    if (item === null) throw new Error("no message");
    await app.user.click(within(item).getByRole("button", { name: "Draft an issue with AI" }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Draft an issue with AI" })).getByRole("button", {
        name: "Write the draft",
      }),
    );
    const review = await screen.findByRole("dialog", { name: "New issue" });
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(await within(review).findByRole("alert")).toBeDefined();
    // The issue is made: its details lock, since sending again only makes the sub-issues left.
    expect(within(review).getByText(/#4 is made and keeps these details/)).toBeDefined();
    expect(
      ["Title", "Description"].map((name) =>
        within(review)
          .getByRole("textbox", { name: new RegExp(name) })
          .hasAttribute("disabled"),
      ),
    ).toEqual([true, true]);
    expect(
      ["Column", "Priority", "Assignee", "Delegate to an agent"].map((name) =>
        within(review).getByRole("combobox", { name }).hasAttribute("disabled"),
      ),
    ).toEqual([true, true, true, true]);
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByRole("heading", { level: 1, name: "#4 Restock the matte card" })).toBeDefined();
    expect(app.server.work.issues.map((issue) => issue.title).slice(3)).toEqual([
      "Restock the matte card",
      "Ask for quotes",
    ]);
  });
});

describe("the fake server's rules for issues", () => {
  const WS = "/api/v1/workspaces/workspace_birchwood";
  function caller(userId = "usr_ana") {
    const server = newServer();
    const jar = newJar();
    jar.session = server.sessionFor(userId);
    const call = async (method: string, path: string, body?: unknown) => {
      const answer = await server.fetch(jar)(`${WS}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return answer.status;
    };
    const done = () => {
      const issue = server.work.issues.find((each) => each.status === "done");
      if (issue === undefined) throw new Error("no finished issue");
      return issue;
    };
    return { server, call, done };
  }

  test("an issue delegated in a finished column is refused and never made", async () => {
    const { server, call, done } = caller();
    const sessions = server.work.extras.sessions.length;
    const status = await call("POST", "/issues", {
      title: "Too late",
      columnId: done().columnId,
      delegate: { type: "agent", id: "agt_scout" },
    });
    expect([status, server.work.issues.length, server.work.extras.sessions.length]).toEqual([
      409,
      3,
      sessions,
    ]);
  });

  test("a patch refused anywhere changes nothing: an unknown field, or an agent on a finished issue", async () => {
    const { server, call, done } = caller();
    server.work.extras.fields.push({
      id: "ifld_note",
      workspaceId: "workspace_birchwood",
      kind: "text",
      name: "Note",
      options: [],
    });
    const issue = done();
    const before = JSON.stringify(issue);
    expect(
      await call("PATCH", `/issues/${issue.id}`, {
        title: "Renamed",
        fields: { ifld_note: "kept?", ifld_missing: "x" },
      }),
    ).toBe(400);
    expect(
      await call("PATCH", `/issues/${issue.id}`, {
        title: "Renamed",
        delegate: { type: "agent", id: "agt_scout" },
      }),
    ).toBe(409);
    expect(JSON.stringify(issue)).toBe(before);
  });

  test("asking an agent on a finished issue is refused and hands it to nobody", async () => {
    const { server, call, done } = caller();
    const issue = done();
    const sessions = server.work.extras.sessions.length;
    expect(await call("POST", `/issues/${issue.id}/ask-agent`, { agentId: "agt_scout" })).toBe(409);
    expect([issue.delegate, issue.assignee, server.work.extras.sessions.length]).toEqual([
      null,
      null,
      sessions,
    ]);
  });

  test("a draft from another workspace's channel is a missing channel", async () => {
    const { server, call } = caller();
    server.state.channels.push({
      id: "ch_night",
      workspaceId: "workspace_nightshift",
      name: "night",
      topic: "",
      isGeneral: false,
      visibility: "public",
      budgetPerMonthUsd: null,
      createdAt: TEST_NOW.toISOString(),
      memberIds: ["usr_jonas"],
    });
    server.state.messages.push(said({ id: "msg_night", body: "Night shift secrets", channelId: "ch_night" }));
    expect(
      await call("POST", "/issues/spec", {
        agentId: "agt_scout",
        channelId: "ch_night",
        messageId: "msg_night",
      }),
    ).toBe(404);
  });

  test("an admin removes only a field of their own workspace", async () => {
    const { server, call } = caller();
    server.work.extras.fields.push({
      id: "ifld_night",
      workspaceId: "workspace_nightshift",
      kind: "text",
      name: "Shift",
      options: [],
    });
    expect(await call("DELETE", "/issue-fields/ifld_night")).toBe(404);
    expect(server.work.extras.fields.map((field) => field.id)).toEqual(["ifld_night"]);
  });
});
