// The agent's side of an issue and the organising of many: delegating starts a session, who reads it and
// what they don't (the spend), sub-issues and blockers, criteria with evidence and a check, triage, a saved
// view whose filter is an OR, the peek from the keyboard and "My sessions".
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import { newJar } from "../../../../dev/fake-server.ts";
import { type App, chooseOption, newServer, renderApp, TEST_NOW } from "../../../../test/app.tsx";

const ISSUES = "/workspace/workspace_birchwood/issues";
const BOARD = `${ISSUES}?view=board`;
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
  test("handing it to the agent starts its session, and the timeline says who handed it over", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    await app.user.click(screen.getByRole("button", { name: "Hand to Scout" }));
    const session = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(session).findByText("Working")).toBeDefined();
    expect(within(session).getByText("Asked")).toBeDefined();
    expect(within(session).getByText(/spent \$0\.02/)).toBeDefined();
    expect(within(session).getByText("Reading the issue and its criteria.")).toBeDefined();
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(await within(activity).findByText(/Ana Beatriz Souza delegated it to Scout/)).toBeDefined();
    expect(app.server.work.issues[0]?.assignee).toEqual({ type: "person", id: "usr_jonas" });
  });

  test("a member reads the session but not what it spent, nor what the agent did in a conversation they don't read", async () => {
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_iris" });
    await app.user.click(await screen.findByRole("button", { name: "Delegation & AI" }));
    const session = await screen.findByRole("region", { name: "Agent session" });
    expect(within(session).getByText("Working")).toBeDefined();
    expect(within(session).queryByText(/spent/) === null).toBe(true);
    // The session ran in Ana's DM with the agent: Iris sees that it works, not what it did.
    expect(within(session).queryByText("Reading last month's changes.") === null).toBe(true);
    expect(
      within(session).getByText("What the agent did is in a conversation you don't read."),
    ).toBeDefined();
  });

  test("a delegation limit is saved with the delegate and its session reads it", async () => {
    const app = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "Delegation & AI" }));
    await app.user.click(await screen.findByRole("button", { name: /^Delegation limit\s*Not set$/ }));
    const dialog = await screen.findByRole("dialog", { name: "Delegation limit" });
    await app.user.type(
      within(dialog).getByRole("textbox", { name: "Objective" }),
      "Notes for 3.2 out by Friday",
    );
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(app.server.work.issues[1]?.delegation).toEqual({ objective: "Notes for 3.2 out by Friday" }),
    );
    expect(await screen.findByRole("button", { name: /^Delegation limit\s*Set$/ })).toBeDefined();
  });

  test("session cap is hidden without view_usage or when un-delegated and unset, and visible when delegated or set for admins", async () => {
    // Plain member (Íris) never sees Session cap, even inside Delegation & AI on a delegated issue with a cap set.
    const memberServer = newServer();
    if (memberServer.work.issues[1] !== undefined) memberServer.work.issues[1].sessionCapUsd = 5;
    const memberApp = await renderApp({ path: issuePage("2"), signedInAs: "usr_iris", server: memberServer });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });
    await memberApp.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(await screen.findByRole("region", { name: "Agent" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true);
    memberApp.unmount();

    // Admin (Ana) on un-delegated issue #1 with sessionCapUsd === null: hidden inside Delegation & AI.
    const unsetApp = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await unsetApp.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(await screen.findByRole("region", { name: "Agent" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true);
    unsetApp.unmount();

    // Admin (Ana) on delegated issue #2 (even with sessionCapUsd === null): visible inside Delegation & AI.
    const delegatedApp = await renderApp({ path: issuePage("2"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });
    await delegatedApp.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(await screen.findByRole("textbox", { name: "Cap per session (US$)" })).toBeDefined();
    delegatedApp.unmount();

    // Admin (Ana) on un-delegated issue #1 when sessionCapUsd is already set: visible inside Delegation & AI.
    const presetServer = newServer();
    if (presetServer.work.issues[0] !== undefined) presetServer.work.issues[0].sessionCapUsd = 12;
    const presetApp = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server: presetServer });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await presetApp.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    expect(
      ((await screen.findByRole("textbox", { name: "Cap per session (US$)" })) as HTMLInputElement).value,
    ).toBe("12");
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
    const related = await screen.findByRole("region", { name: "Related" });
    await chooseOption(
      app,
      within(related).getByRole("combobox", { name: "Blocked by…" }),
      "#2 Draft the release notes",
    );
    await within(related).findByRole("link", { name: /#2 Draft the release notes/ });
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(await within(activity).findAllByText(/marked it blocked by a private issue/)).toHaveLength(1);
    expect(within(activity).queryByText(/blocked by #2/) === null).toBe(true);
  });

  test("a sub-issue made from the issue, a blocker picked and taken off, and the criteria edited", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const related = await screen.findByRole("region", { name: "Related" });
    await app.user.type(
      within(related).getByRole("textbox", { name: "New subtask title" }),
      "Ask for paper quotes",
    );
    await app.user.click(within(related).getByRole("button", { name: "Add a sub-issue" }));
    expect(await within(related).findByRole("link", { name: /#4 Ask for paper quotes/ })).toBeDefined();

    await chooseOption(
      app,
      within(related).getByRole("combobox", { name: "Blocked by…" }),
      "#2 Draft the release notes",
    );
    expect(await within(related).findByRole("link", { name: /#2 Draft the release notes/ })).toBeDefined();
    await app.user.click(within(related).getByRole("button", { name: "#2 no longer blocks it" }));
    await waitFor(() =>
      expect(within(related).queryByRole("link", { name: /#2 Draft the release notes/ }) === null).toBe(true),
    );

    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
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
    await app.user.click(await screen.findByRole("button", { name: "Delegation & AI" }));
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
    await app.user.click(await screen.findByRole("button", { name: "Delegation & AI" }));
    const panel = await screen.findByRole("region", { name: "Agent session" });
    expect(await within(panel).findByText("The sessions could not be loaded")).toBeDefined();
    await app.user.click(within(panel).getByRole("button", { name: "Retry" }));
    // The retry came back with no sessions (not still on its way): only then is the panel gone for good.
    await waitFor(() => {
      const sessions = app.runtime.queryClient
        .getQueryCache()
        .findAll()
        .filter((query) => JSON.stringify(query.queryKey).includes("listIssueSessions"));
      expect(sessions.length > 0 && sessions.every((query) => query.state.status === "success")).toBe(true);
    });
    expect(screen.queryByRole("region", { name: "Agent session" }) === null).toBe(true);
  });

  test("evidence on a criterion, then an agent checks the criteria against it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "Delegation & AI" }));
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

    await app.user.click(within(criteria).getByRole("button", { name: "Check the criteria" }));
    expect(await within(criteria).findByText("The evidence shows it.")).toBeDefined();
    expect(within(criteria).getByText("No evidence yet.")).toBeDefined();
    await waitFor(() =>
      expect(app.server.work.issues[0]?.criteria.find((c) => c.text === "Paper ordered")?.done).toBe(true),
    );
  });

  test("triage: the suggestion with its reason, applied without the part unpicked", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    // Nothing waits, so no triage shows until Delegation & AI is opened and triage is requested.
    expect(screen.queryByRole("region", { name: "Triage" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Delegation & AI" }));
    await app.user.click(await screen.findByRole("button", { name: "Suggest a triage" }));
    const triage = await screen.findByRole("region", { name: "Triage" });
    expect(await within(triage).findByText("Nothing in the text asks for hurry.")).toBeDefined();
    await app.user.click(within(triage).getByRole("checkbox", { name: "Labels: triaged" }));
    await app.user.click(within(triage).getByRole("button", { name: "Apply what's picked" }));
    await waitFor(() => expect(app.server.work.issues[0]?.triage?.state).toBe("accepted"));
    expect(app.server.work.issues[0]?.priority).toBe("medium");
    expect(app.server.work.issues[0]?.labels).toEqual([]);
    expect(app.server.work.issues[0]?.delegate).toEqual({ type: "agent", id: "agt_scout" });
    expect(await screen.findByText(/Ana Beatriz Souza accepted the triage/)).toBeDefined();
    expect(screen.queryByRole("region", { name: "Triage" }) === null).toBe(true);
  });
});

describe("organising many issues", () => {
  const lane = (name: RegExp) => screen.getByRole("region", { name });
  /** Opens the one menu that narrows the issues, by what its button says is applied. */
  const narrow = async (app: App, applied: string, item: string) => {
    await app.user.click(await screen.findByRole("button", { name: applied }));
    // The menu's actions are items; the views and who the issues are with are its choices.
    const role = /^(Edit|Clear|Show|Hide)/.test(item) ? "menuitem" : "menuitemradio";
    await app.user.click(await screen.findByRole(role, { name: item }));
  };
  const titles = () =>
    screen
      .getAllByRole("region", { name: /cards$/ })
      .flatMap((region) => within(region).queryAllByRole("listitem"))
      .map((item) => within(item).getAllByRole("link")[0]?.textContent);

  test("a saved view whose filter is an OR narrows the board and stays in the list of views", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    await narrow(app, "All issues", "Edit the filter…");
    const dialog = await screen.findByRole("dialog", { name: "Filter" });
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Match" }), "Any of these");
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
    // The menu's button names the view applied.
    await narrow(app, "Hot or notes", "Clear");
    expect(within(lane(/^Done/)).getAllByRole("listitem")).toHaveLength(1);
  });

  test("the keyboard: j selects, Space peeks beside the board, Escape closes it, ? lists the shortcuts", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    act(() => {
      fireEvent.keyDown(window, { key: "j" });
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: " " });
    });
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();
    // Beside the board the title is the panel's one h2, and the issue's parts are its h3 sections.
    expect(within(peek).getAllByRole("heading", { level: 2 })).toHaveLength(1);
    expect(within(peek).getByRole("heading", { level: 3, name: "Details" })).toBeDefined();
    expect(within(peek).getByRole("heading", { level: 3, name: "Activity" })).toBeDefined();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Issue open on the side" }) === null).toBe(true),
    );
    act(() => {
      fireEvent.keyDown(window, { key: "?" });
    });
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeDefined();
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
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await narrow(app, "All issues", "Hot ones");
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "My sessions" }));
    await screen.findByRole("list", { name: "Under way" });
    expect(app.address()).toBe(`${ISSUES}?view=board&show=sessions`);
    await app.user.click(screen.getByRole("button", { name: "All issues" }));
    expect(await screen.findByRole("button", { name: "Hot ones" })).toBeDefined();
    expect(app.address()).toBe(BOARD);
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
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await narrow(app, "All issues", "Edit the filter…");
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
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^To do/ });
    await narrow(app, "All issues", "Full");
    await narrow(app, "Full", "Edit the filter…");
    const dialog = await screen.findByRole("dialog", { name: "Full" });
    expect(
      within(dialog)
        .getAllByRole("button", { name: /^Add a (rule|group)$/ })
        .map((button) => button.hasAttribute("disabled")),
    ).toEqual([true, true, true]);
  });

  test("the peek moved to another issue opens it fresh, without the last one's editor", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    const press = (key: string) =>
      act(async () => {
        fireEvent.keyDown(window, { key });
      });
    const peek = async (title: string) => {
      const aside = await screen.findByRole("complementary", { name: "Issue open on the side" });
      await within(aside).findByRole("heading", { level: 2, name: title });
      return aside;
    };
    await press("j");
    await press(" ");
    await peek("Reprint the spring catalogue");
    await press("j");
    await peek("Draft the release notes");
    await press("k");
    const first = await peek("Reprint the spring catalogue");
    await app.user.click(within(first).getByRole("button", { name: "Delegation & AI" }));
    await app.user.click(within(first).getByRole("button", { name: "Edit the criteria" }));
    expect(within(first).getByRole("textbox", { name: "Criterion 1" })).toBeDefined();
    await press("j");
    const second = await peek("Draft the release notes");
    expect(within(second).queryByRole("textbox", { name: "Criterion 1" }) === null).toBe(true);
  });

  test("“My sessions” lists the sessions of the issues the person delegated", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "My sessions" }));
    const open = await screen.findByRole("list", { name: "Under way" });
    expect(within(open).getByRole("link", { name: /^#2 Draft the release notes/ })).toBeDefined();
    expect(within(open).getByText("Scout · Working")).toBeDefined();
  });

  test("an admin adds a typed field and the issue keeps a value in it", async () => {
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana" });
    const fields = await screen.findByRole("region", { name: "Details" });
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Manage the fields" }));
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

  test("an option taken off and typed again comes back with its own id, not a second one", async () => {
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
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Manage the fields" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage the fields" });
    const options = within(dialog).getByRole("textbox", { name: "Options of Size" });
    const stored = () => app.server.work.extras.fields[0]?.options.map((o) => [o.id, o.retired === true]);
    await app.user.clear(options);
    await app.user.type(options, "Small");
    await app.user.tab();
    await waitFor(() =>
      expect(stored()).toEqual([
        ["opt_s", false],
        ["opt_m", true],
      ]),
    );
    await app.user.clear(options);
    await app.user.type(options, "Small, Medium");
    await app.user.tab();
    await waitFor(() =>
      expect(stored()).toEqual([
        ["opt_s", false],
        ["opt_m", false],
      ]),
    );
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
    await app.user.click(await screen.findByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Manage the fields" }));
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
    expect(await screen.findByRole("heading", { level: 1, name: "Restock the matte card" })).toBeDefined();
    expect(app.server.work.issues[3]?.criteria.map((criterion) => criterion.text)).toEqual([
      "500 sheets in stock",
    ]);
  });

  test("from a routine test's thread with no reply yet, the draft reads that thread, not the channel", async () => {
    const server = newServer();
    server.state.messages.push(
      said({ id: "msg_before", body: "Earlier ordinary request" }),
      said({
        id: "msg_test",
        body: "Draft-only instruction",
        meta: { routine: { routineId: "rtn_1", name: "Digest", test: true }, spawnsThread: true },
      }),
    );
    server.chat.thread("msg_test", "usr_ana", { title: "Digest test" });
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/threads/msg_test",
      signedInAs: "usr_ana",
      server,
    });
    const item = (await screen.findByText("Draft-only instruction")).closest("article");
    if (item === null) throw new Error("no message");
    await app.user.click(within(item).getByRole("button", { name: "Draft an issue with AI" }));
    const ask = await screen.findByRole("dialog", { name: "Draft an issue with AI" });
    await app.user.click(within(ask).getByRole("button", { name: "Write the draft" }));
    const review = await screen.findByRole("dialog", { name: "New issue" });
    expect((within(review).getByRole("textbox", { name: /Title/ }) as HTMLInputElement).value).toBe(
      "Draft-only instruction",
    );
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
      await screen.findByRole("heading", { level: 1, name: "Renegotiate the paper contract" }),
    ).toBeDefined();
    expect(app.server.work.issues.slice(3).map((issue) => [issue.title, issue.channelId])).toEqual([
      ["Renegotiate the paper contract", "ch_board"],
      ["Ask two suppliers", "ch_board"],
    ]);
    // Iris is in the workspace but not in #board: neither issue reaches her.
    const iris = newJar();
    iris.session = app.server.sessionFor("usr_iris");
    const seen = await Promise.all(
      app.server.work.issues
        .slice(3)
        .map(
          async (issue) =>
            (
              await app.server.fetch(iris)(
                `/api/v1/workspaces/workspace_birchwood/issues/seq/${issue.number}`,
                { method: "GET" },
              )
            ).status,
        ),
    );
    expect(seen).toEqual([404, 404]);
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
    const sending = app.server.hold("createIssue");
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    // While it is being made, what was sent can't change under it.
    await waitFor(() =>
      expect(within(review).getByRole("textbox", { name: /Title/ }).hasAttribute("disabled")).toBe(true),
    );
    const sub = within(review).getByRole("checkbox", { name: /Ask for quotes/ });
    expect(
      [within(review).getByRole("button", { name: "Cancel" }), sub].map((control) =>
        control.hasAttribute("disabled"),
      ),
    ).toEqual([true, true]);
    sending.release();
    expect(await within(review).findByRole("alert")).toBeDefined();
    // The sub-issue wasn't made: it can still be left out before sending again.
    expect(sub.hasAttribute("disabled")).toBe(false);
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
      [
        ...["Column", "Priority", "Assignee"].map((name) => within(review).getByRole("combobox", { name })),
        within(review).getByRole("switch", { name: "Hand it to Scout" }),
      ].map((control) => control.hasAttribute("disabled")),
    ).toEqual([true, true, true, true]);
    await app.user.click(within(review).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Restock the matte card" })).toBeDefined();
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
    const open = () => {
      const issue = server.work.issues.find((each) => each.status !== "done" && each.status !== "canceled");
      if (issue === undefined) throw new Error("no open issue");
      return issue;
    };
    const column = (stage: string) => {
      const found = server.work.columns.find(
        (each) => each.workspaceId === "workspace_birchwood" && each.stage === stage,
      );
      if (found === undefined) throw new Error(`no ${stage} column`);
      return found;
    };
    return { server, call, jar, done, open, column };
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

  test("a delegation with no assignee makes whoever delegated the assignee", async () => {
    const { server, call } = caller();
    expect(
      await call("POST", "/issues", { title: "Count", delegate: { type: "agent", id: "agt_scout" } }),
    ).toBe(201);
    expect(server.work.issues.at(-1)?.assignee).toEqual({ type: "person", id: "usr_ana" });
  });

  test("a column's agent takes the issue only on entering that open column, and never over the edit's own choice", async () => {
    const { call, open, column } = caller();
    const issue = open();
    issue.delegate = null;
    const here = column(issue.status);
    here.agentId = "agt_scout";
    // Reordering in place is no entrance.
    expect(await call("PATCH", `/issues/${issue.id}`, { columnId: here.id, boardPosition: 7 })).toBe(200);
    expect(issue.delegate).toBeNull();
    // Entering with `delegate: null` keeps it with nobody.
    const next = column(issue.status === "todo" ? "in_progress" : "todo");
    next.agentId = "agt_scout";
    expect(await call("PATCH", `/issues/${issue.id}`, { columnId: next.id, delegate: null })).toBe(200);
    expect([issue.columnId, issue.delegate]).toEqual([next.id, null]);
  });

  test("another workspace's column is a missing column", async () => {
    const { server, call, open } = caller();
    server.work.columns.push({
      id: "col_night",
      workspaceId: "workspace_nightshift",
      name: "",
      position: 0,
      stage: "todo",
      agentId: null,
    });
    const issue = open();
    const before = issue.columnId;
    expect(await call("PATCH", `/issues/${issue.id}`, { columnId: "col_night" })).toBe(404);
    expect(issue.columnId).toBe(before);
  });

  test("naming the current agent again on a finished issue is refused", async () => {
    const { call, done } = caller();
    const issue = done();
    issue.delegate = { type: "agent", id: "agt_scout" };
    expect(await call("PATCH", `/issues/${issue.id}`, { delegate: { type: "agent", id: "agt_scout" } })).toBe(
      409,
    );
  });

  test("a blocker's id comes from the JSON only, not the query", async () => {
    const { server, call } = caller();
    const [blocked, blocker] = server.work.issues;
    if (blocked === undefined || blocker === undefined) throw new Error("no issues");
    const blocks = server.work.extras.blocks.length;
    expect(await call("POST", `/issues/${blocked.id}/blocked-by?issueId=${blocker.id}`, {})).toBe(404);
    expect(await call("POST", `/issues/${blocked.id}/blocked-by?body.issueId=${blocker.id}`, {})).toBe(404);
    expect(server.work.extras.blocks.length).toBe(blocks);
  });

  test("a field takes only a value of its kind, a select only one of its options", async () => {
    const { server, call, open } = caller();
    server.work.extras.fields.push({
      id: "ifld_kind",
      workspaceId: "workspace_birchwood",
      kind: "select",
      name: "Kind",
      options: [{ id: "opt_a", label: "A" }],
    });
    const issues = server.work.issues.length;
    expect(await call("POST", "/issues", { title: "Odd", fields: { ifld_kind: "opt_nope" } })).toBe(400);
    expect(server.work.issues.length).toBe(issues);
    const issue = open();
    issue.fields = {};
    expect(
      await call("PATCH", `/issues/${issue.id}`, { title: "Renamed", fields: { ifld_kind: "opt_nope" } }),
    ).toBe(400);
    expect([issue.title === "Renamed", issue.fields]).toEqual([false, {}]);
    expect(await call("PATCH", `/issues/${issue.id}`, { fields: { ifld_kind: "opt_a" } })).toBe(200);
    expect(issue.fields).toEqual({ ifld_kind: "opt_a" });
  });

  test("naming the current agent again starts its session when it has none open, and only then", async () => {
    const { server, call, open } = caller();
    const issue = open();
    issue.delegate = { type: "agent", id: "agt_scout" };
    server.work.extras.endSessions(issue.id, null, TEST_NOW.toISOString());
    const ask = () => call("PATCH", `/issues/${issue.id}`, { delegate: { type: "agent", id: "agt_scout" } });
    const opened = () =>
      server.work.extras.sessions.filter(
        (each) => each.issueId === issue.id && ["pending", "active", "awaiting_input"].includes(each.state),
      ).length;
    expect(await ask()).toBe(200);
    expect(opened()).toBe(1);
    expect(await ask()).toBe(200);
    expect(opened()).toBe(1);
  });

  test("reopening a finished issue while naming its agent again starts the session", async () => {
    const { server, call, done, column } = caller();
    const issue = done();
    issue.delegate = { type: "agent", id: "agt_scout" };
    server.work.extras.endSessions(issue.id, null, TEST_NOW.toISOString());
    expect(
      await call("PATCH", `/issues/${issue.id}`, {
        columnId: column("in_progress").id,
        delegate: { type: "agent", id: "agt_scout" },
      }),
    ).toBe(200);
    expect(server.work.extras.hasOpen(issue.id, "agt_scout")).toBe(true);
  });

  test("a draft from a picked message reads the channel up to it, not what came after", async () => {
    const { server, call } = caller();
    server.state.messages.push(
      said({ id: "msg_a", body: "Order matte card\n- 500 sheets" }),
      said({ id: "msg_b", body: "Unrelated\n- later point" }),
    );
    const jar = newJar();
    jar.session = server.sessionFor("usr_ana");
    const answer = await server.fetch(jar)(`${WS}/issues/spec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "agt_scout", channelId: "ch_general", messageId: "msg_a" }),
    });
    const { spec } = (await answer.json()) as { spec: { criteria: string[] } };
    expect(spec.criteria.includes("later point")).toBe(false);
    expect(spec.criteria.includes("500 sheets")).toBe(true);
    expect(
      await call("POST", "/issues/spec", {
        agentId: "agt_scout",
        channelId: "ch_general",
        messageId: "msg_x",
      }),
    ).toBe(404);
  });

  test("a field's options are checked before anything changes, and a renamed option keeps its value", async () => {
    const { server, call, open } = caller();
    server.work.extras.fields.push(
      {
        id: "ifld_kind",
        workspaceId: "workspace_birchwood",
        kind: "select",
        name: "Kind",
        options: [{ id: "opt_a", label: "A" }],
      },
      { id: "ifld_note", workspaceId: "workspace_birchwood", kind: "text", name: "Note", options: [] },
    );
    const issue = open();
    issue.fields = { ifld_kind: "opt_a", ifld_note: "kept" };
    expect(
      await Promise.all([
        call("PATCH", "/issue-fields/ifld_kind", { name: "Gone", options: [] }),
        call("PATCH", "/issue-fields/ifld_kind", { options: [{ id: "opt_nope", label: "B" }] }),
        call("PATCH", "/issue-fields/ifld_note", { options: [{ label: "B" }] }),
      ]),
    ).toEqual([400, 400, 400]);
    expect(server.work.extras.fields.find((field) => field.id === "ifld_kind")?.name).toBe("Kind");
    expect(
      await call("PATCH", "/issue-fields/ifld_kind", { options: [{ id: "opt_a", label: "Renamed" }] }),
    ).toBe(200);
    expect(issue.fields).toEqual({ ifld_kind: "opt_a", ifld_note: "kept" });
    // Taken off the list, the option retires: the issue keeps it, and it can't be picked again.
    expect(await call("PATCH", "/issue-fields/ifld_kind", { options: [{ label: "B" }] })).toBe(200);
    expect(issue.fields).toEqual({ ifld_kind: "opt_a", ifld_note: "kept" });
    expect(await call("PATCH", `/issues/${issue.id}`, { fields: { ifld_kind: "opt_a" } })).toBe(400);
  });

  test("a session's activities show only to who asked for it: the conversation is their DM with the agent", async () => {
    const { server, call, jar, open } = caller();
    const issue = open();
    issue.delegate = null;
    expect(await call("PATCH", `/issues/${issue.id}`, { delegate: { type: "agent", id: "agt_scout" } })).toBe(
      200,
    );
    const iris = newJar();
    iris.session = server.sessionFor("usr_iris");
    const path = `${WS}/issues/${issue.id}/sessions`;
    const theirs = (await (await server.fetch(iris)(path, { method: "GET" })).json()) as {
      sessions: { activities: unknown }[];
    };
    const mine = (await (await server.fetch(jar)(path, { method: "GET" })).json()) as {
      sessions: { activities: unknown }[];
    };
    expect(JSON.stringify(mine.sessions[0]?.activities)).toContain("Reading the issue and its criteria.");
    expect(theirs.sessions[0]?.activities === null).toBe(true);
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

  test("S11-S14: web fake enforces debate project scope, blocker viewer ACL, checklist audience intersection, column-move position, and 300-char item cap", async () => {
    const { server, jar } = caller();
    const post = async (asUser: string, path: string, body?: unknown, method = "POST") => {
      const userJar = newJar();
      userJar.session = server.sessionFor(asUser);
      const res = await server.fetch(userJar)(`${WS}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };

    // Private channel for Ana only
    const chRes = await post("usr_ana", "/channels", { name: "ana-vault", visibility: "private" });
    const vaultId = (chRes.body as { id: string }).id;

    // S11: private project task cannot open workspace debate without channel (403); with vault channel preserves projectId + compatible parent
    const privTaskRes = await post("usr_ana", "/issues", {
      title: "Roadmap secret",
      projectId: "prj_roadmap",
      channelId: vaultId,
    });
    const privTask = privTaskRes.body as { id: string; number: number };
    const privNoChanRes = await post("usr_ana", "/issues", {
      title: "Roadmap no chan",
      projectId: "prj_roadmap",
    });
    const privNoChan = privNoChanRes.body as { id: string };
    const badDebate = await post("usr_ana", "/debates", {
      title: "Leak",
      goal: "Should fail",
      agentIds: ["agt_scout"],
      sourceIssueId: privNoChan.id,
    });
    expect(badDebate.status).toBe(403);
    const okDebate = await post("usr_ana", "/debates", {
      title: "Vault debate",
      goal: "Plan safely",
      agentIds: ["agt_scout"],
      sourceIssueId: privTask.id,
      channelId: vaultId,
    });
    expect(okDebate.status).toBe(201);
    const derived = await post("usr_ana", `/debates/${(okDebate.body as { id: string }).id}/issues`, {
      items: [{ title: "Derived private step" }],
    });
    expect(derived.status).toBe(201);
    const derivedSeq = (derived.body as { numbers: number[] }).numbers[0];
    const derivedFull = (await post("usr_ana", `/issues/seq/${derivedSeq}`, undefined, "GET")).body as {
      projectId: string | null;
      parent: { id: string } | null;
    };
    expect(derivedFull.projectId).toBe("prj_roadmap");
    expect(derivedFull.parent?.id).toBe(privTask.id);

    // S12: viewer on private project is rejected (403) on addIssueBlocker, and checklist issue.updated crosses project & channel audience
    await post("usr_ana", "/projects/prj_roadmap/members", { userId: "usr_iris", role: "viewer" });
    const blockerAttempt = await post("usr_iris", `/issues/${privNoChan.id}/blocked-by`, {
      issueId: privNoChan.id,
    });
    expect(blockerAttempt.status).toBe(403);

    const anaEvents: Record<string, unknown>[] = [];
    const jonasEvents: Record<string, unknown>[] = [];
    const anaSock = server.socketFactory(jar)(
      "wss://vanr.test/api/v1/realtime?workspaceId=workspace_birchwood",
    );
    anaSock.onmessage = (ev) => {
      if (typeof ev.data === "string") anaEvents.push(JSON.parse(ev.data) as Record<string, unknown>);
    };
    const jonasJar = newJar();
    jonasJar.session = server.sessionFor("usr_jonas");
    const jonasSock = server.socketFactory(jonasJar)(
      "wss://vanr.test/api/v1/realtime?workspaceId=workspace_birchwood",
    );
    jonasSock.onmessage = (ev) => {
      if (typeof ev.data === "string") jonasEvents.push(JSON.parse(ev.data) as Record<string, unknown>);
    };
    const clRes = await post("usr_ana", `/issues/${privTask.id}/checklists`, { title: "Private list" });
    expect(clRes.status).toBe(201);
    const clId = (clRes.body as { checklist: { id: string } }).checklist.id;
    expect(
      anaEvents.some((f) => {
        const event = f.event as { type?: string; issueId?: string } | undefined;
        return event?.type === "issue.updated" && event.issueId === privTask.id;
      }),
    ).toBe(true);
    expect(
      jonasEvents.some((f) => {
        const event = f.event as { type?: string; issueId?: string } | undefined;
        return event?.type === "issue.updated" && event.issueId === privTask.id;
      }),
    ).toBe(false);

    // S14: checklist item title > 300 chars rejected on create & PATCH
    const tooLong = "a".repeat(301);
    expect(
      (await post("usr_ana", `/issues/${privTask.id}/checklists/${clId}/items`, { title: tooLong })).status,
    ).toBe(400);
    const itemRes = await post("usr_ana", `/issues/${privTask.id}/checklists/${clId}/items`, { title: "OK" });
    expect(itemRes.status).toBe(201);
    const itemId = (itemRes.body as { item: { id: string } }).item.id;
    expect(
      (
        await post(
          "usr_ana",
          `/issues/${privTask.id}/checklists/${clId}/items/${itemId}`,
          { title: tooLong },
          "PATCH",
        )
      ).status,
    ).toBe(400);

    // S13: moving across columns without boardPosition/after places card at top before `after` reorder
    const a = (await post("usr_ana", "/issues", { title: "A", projectId: "prj_catalogue" })).body as {
      id: string;
    };
    const b = (await post("usr_ana", "/issues", { title: "B", projectId: "prj_roadmap" })).body as {
      id: string;
    };
    await post("usr_ana", `/issues/${b.id}`, { projectId: "prj_catalogue" }, "PATCH");
    const c = (await post("usr_ana", "/issues", { title: "C", projectId: "prj_catalogue" })).body as {
      id: string;
    };
    await post("usr_ana", `/issues/${c.id}`, { after: b.id }, "PATCH");
    const listed = (await post("usr_ana", "/issues?projectId=prj_catalogue", undefined, "GET")).body as {
      issues: { title: string }[];
    };
    expect(listed.issues.map((i) => i.title)).toEqual(["B", "C", "A"]);

    // S21: after source task's project turns private, outsiders lose origin.issueSeq and createDebateIssue returns 403
    const openProj = (await post("usr_ana", "/projects", { name: "Will restrict", visibility: "workspace" }))
      .body as { project: { id: string } };
    const srcTask = (
      await post("usr_iris", "/issues", { title: "Source for debate", projectId: openProj.project.id })
    ).body as { id: string; number: number };
    const irisDebate = (
      await post("usr_iris", "/debates", {
        title: "Open debate before restriction",
        goal: "Decide plan",
        agentIds: ["agt_scout"],
        sourceIssueId: srcTask.id,
      })
    ).body as { id: string; origin: { kind: string; issueSeq?: number } | null };
    expect(irisDebate.origin?.issueSeq).toBe(srcTask.number);
    expect(
      (await post("usr_ana", `/projects/${openProj.project.id}`, { visibility: "private" }, "PATCH")).status,
    ).toBe(200);
    const irisDetail = (await post("usr_iris", `/debates/${irisDebate.id}`, undefined, "GET")).body as {
      origin: { kind: string; issueSeq?: number } | null;
    };
    expect(irisDetail.origin).toEqual({ kind: "issue" });
    const irisList = (await post("usr_iris", "/debates", undefined, "GET")).body as {
      debates: { id: string; origin: { kind: string; issueSeq?: number } | null }[];
    };
    expect(irisList.debates.find((d) => d.id === irisDebate.id)?.origin).toEqual({ kind: "issue" });
    const anaDetail = (await post("usr_ana", `/debates/${irisDebate.id}`, undefined, "GET")).body as {
      origin: { kind: string; issueSeq?: number } | null;
    };
    expect(anaDetail.origin?.issueSeq).toBe(srcTask.number);
    const blockedConvert = await post("usr_iris", `/debates/${irisDebate.id}/issues`, {
      items: [{ title: "Should fail 403" }],
    });
    expect(blockedConvert.status).toBe(403);

    // S22: explicit delegate: null overrides legacy agent assignee on create in both private and workspace projects
    const privNoDel = await post("usr_ana", "/issues", {
      title: "Private explicit null delegate",
      projectId: "prj_roadmap",
      assignee: { type: "agent", id: "agt_scout" },
      delegate: null,
    });
    expect(privNoDel.status).toBe(201);
    expect((privNoDel.body as { delegate: unknown; assignee: unknown }).delegate).toBeNull();
    expect((privNoDel.body as { delegate: unknown; assignee: unknown }).assignee).toBeNull();
    const wsNoDel = await post("usr_ana", "/issues", {
      title: "Workspace explicit null delegate",
      projectId: "prj_catalogue",
      assignee: { type: "agent", id: "agt_scout" },
      delegate: null,
    });
    expect(wsNoDel.status).toBe(201);
    expect((wsNoDel.body as { delegate: unknown; assignee: unknown }).delegate).toBeNull();
  });
});
