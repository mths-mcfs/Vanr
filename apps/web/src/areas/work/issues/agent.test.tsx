// The agent's side of an issue and the organising of many: delegating starts a session, who reads it and
// what they don't (the spend), sub-issues and blockers, criteria with evidence and a check, triage, a saved
// view whose filter is an OR, the board's peek from the keyboard and "My sessions".
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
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
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByRole("heading", { level: 1, name: "#4 Restock the matte card" })).toBeDefined();
    expect(app.server.work.issues.map((issue) => issue.title).slice(3)).toEqual([
      "Restock the matte card",
      "Ask for quotes",
    ]);
  });
});
