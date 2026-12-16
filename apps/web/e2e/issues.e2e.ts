// The issues end to end, against the real server: the owner writes an issue whose list lines become its
// criteria, drags its card from "To do" to "In progress" with the mouse, carries it on to "In review"
// from the keyboard, and opens it to meet a criterion and comment. Each move is still there after a
// reload, and a second member opening the board sees the card where the owner left it. Then the agent's
// side: the owner peeks at a card from the keyboard, saves a view whose filter is an OR from the one menu
// that narrows the issues, and delegates an issue to an agent, whose session moves from working to done on
// the issue's page. The board is the list's other view, opened by its address.
import { expect, test } from "./fixtures.ts";
import { card, lane, principalAgent } from "./helpers.ts";

test.describe("the issues board", () => {
  test("write an issue, drag it, move it from the keyboard and open it", async ({
    page,
    browser,
    baseURL,
    locale,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Board Journey" });
    const member = await seedUser({ joins: { by: owner } });
    const title = "Recalibrate the folding machine";
    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/issues?view=board`);

    // An empty board says what belongs there; human creation keeps Markdown lists in the description.
    await expect(page.getByText(t("work", "tracker.empty.title"))).toBeVisible();
    await page
      .getByRole("button", { name: t("work", "tracker.new") })
      .first()
      .click();
    const dialog = page.getByRole("dialog", { name: t("work", "new.title") });
    await dialog.getByRole("textbox", { name: t("work", "new.issueTitle") }).fill(title);
    await dialog
      .getByRole("textbox", { name: t("work", "new.description") })
      .fill("The fold drifts by 2 mm.\n- Fold within 0.5 mm\n- Sample run signed off");
    await dialog.getByRole("button", { name: t("work", "new.submit") }).click();
    await expect(page.getByText(t("work", "new.created", { number: 1 }), { exact: true })).toBeVisible();
    const todo = lane(page, t, "todo");
    await expect(card(todo, title)).toBeVisible();

    // The mouse: drag the card into "In progress"; the server keeps it there.
    const working = lane(page, t, "in_progress");
    await card(todo, title).dragTo(working);
    await expect(card(working, title)).toBeVisible();
    await expect(card(todo, title)).toHaveCount(0);
    await page.reload();
    await expect(card(lane(page, t, "in_progress"), title)).toBeVisible();

    // The keyboard: pick it up, carry it right, drop it in "In review".
    const grab = page.getByRole("button", { name: t("work", "board.grab", { number: 1 }) });
    await grab.focus();
    await page.keyboard.press("Space");
    await expect(
      page.getByRole("status").filter({
        hasText: t("work", "board.picked", {
          number: 1,
          column: t("work", "stage.in_progress"),
          position: 1,
          total: 1,
        }),
      }),
    ).toHaveCount(1);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Space");
    await expect(
      page.getByRole("status").filter({
        hasText: t("work", "board.dropped", {
          number: 1,
          column: t("work", "stage.reviewing"),
          position: 1,
          total: 1,
        }),
      }),
    ).toHaveCount(1);
    const reviewing = lane(page, t, "reviewing");
    await expect(card(reviewing, title)).toBeVisible();
    const api = await apiAs(owner);
    await expect
      .poll(async () => {
        const answer = await api.get(`/api/v1/workspaces/${owner.workspace.id}/issues/seq/1`);
        return ((await answer.json()) as { status: string }).status;
      })
      .toBe("reviewing");

    // The issue: Markdown list stays in description, checklists work inline, and commenting logs activity.
    await card(reviewing, title).getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByText("Fold within 0.5 mm")).toBeVisible();
    const checklists = page.getByRole("region", { name: t("work", "checklists.title") });
    await checklists.getByRole("button", { name: t("work", "checklists.add") }).click();
    await checklists.getByRole("textbox", { name: t("work", "checklists.newTitle") }).fill("Press check");
    await checklists.getByRole("button", { name: t("work", "form.add") }).click();
    await checklists
      .getByRole("textbox", { name: t("work", "checklists.addItemIn", { title: "Press check" }) })
      .fill("Sample signed off");
    await checklists
      .getByRole("textbox", { name: t("work", "checklists.addItemIn", { title: "Press check" }) })
      .press("Enter");
    await checklists.getByRole("checkbox", { name: "Sample signed off" }).click();
    await expect(checklists.getByText("1/1")).toBeVisible();

    const activity = page.getByRole("region", { name: t("work", "issue.activity") });
    await page
      .getByRole("textbox", { name: t("work", "issue.comment") })
      .fill("Rollers swapped, looks right.");
    await page.getByRole("button", { name: t("work", "issue.commentSend") }).click();
    await expect(activity.getByText("Rollers swapped, looks right.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: t("work", "issue.comment") })).toHaveValue("");
    await expect(
      activity.getByText(
        t("work", "event.status", {
          who: owner.name,
          from: t("work", "stage.in_progress"),
          to: t("work", "stage.reviewing"),
        }),
      ),
    ).toBeVisible();

    // Someone else opening the board finds the card where the owner left it.
    const memberApi = await apiAs(member);
    const other = await browser.newContext({
      baseURL,
      locale,
      storageState: await memberApi.storageState(),
    });
    try {
      const theirs = await other.newPage();
      await theirs.goto(`/workspace/${owner.workspace.id}/issues?view=board`);
      const column = lane(theirs, t, "reviewing");
      await expect(card(column, title)).toBeVisible();
    } finally {
      await other.close();
    }
  });

  test("peek from the keyboard, save a view with an OR filter and delegate to an agent", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Delegate Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    await principalAgent(api, owner, { name: "Quill" });
    // The `[[slow:…]]` marker keeps the fake model's run going long enough to see the session working.
    const hot = "[[slow:300]] Restock the paper";
    for (const data of [
      { title: hot, priority: "high" },
      { title: "Order the toner", priority: "low" },
      { title: "Clean the rollers" },
    ])
      expect((await api.post(`${base}/issues`, { data })).ok()).toBe(true);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/issues?view=board`);
    const todo = lane(page, t, "todo");
    await expect(card(todo, "Clean the rollers")).toBeVisible();

    // The keyboard: j selects the first card, Space peeks at it beside the board, Escape closes the peek.
    await page.locator("body").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("j");
    await page.keyboard.press("Escape");
    await page.keyboard.press("j");
    await page.keyboard.press("Space");
    const peek = page.getByRole("complementary", { name: t("work", "peek.label") });
    await expect(peek.getByRole("heading", { level: 2 })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(peek).toHaveCount(0);
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: t("work", "shortcuts.title") })).toBeVisible();
    await page.keyboard.press("Escape");

    // A view whose filter is an OR: high priority, or a title with "toner".
    await page.getByRole("button", { name: t("work", "views.all"), exact: true }).click();
    await page.getByRole("menuitem", { name: t("work", "filter.edit") }).click();
    const builder = page.getByRole("dialog", { name: t("work", "filter.title") });
    await builder.getByRole("combobox", { name: t("work", "filter.match") }).click();
    await page.getByRole("option", { name: t("work", "filter.match.any"), exact: true }).click();
    await builder.getByRole("button", { name: t("work", "filter.addRule") }).click();
    await builder.getByRole("combobox", { name: t("work", "filter.key") }).click();
    await page.getByRole("option", { name: t("work", "filter.keys.priority"), exact: true }).click();
    await builder.getByRole("combobox", { name: t("work", "filter.value") }).click();
    await page.getByRole("option", { name: t("work", "priority.high"), exact: true }).click();
    await builder.getByRole("button", { name: t("work", "filter.addRule") }).click();
    await builder
      .getByRole("combobox", { name: t("work", "filter.key") })
      .nth(1)
      .click();
    await page.getByRole("option", { name: t("work", "filter.keys.title"), exact: true }).click();
    await builder.getByRole("textbox", { name: t("work", "filter.value") }).fill("toner");
    await builder.getByRole("textbox", { name: t("work", "views.saveAs") }).fill("Hot or toner");
    await builder.getByRole("button", { name: t("work", "views.save") }).click();
    await expect(
      page.getByText(t("work", "views.saved", { name: "Hot or toner" }), { exact: true }),
    ).toBeVisible();
    await expect(card(todo, "Order the toner")).toBeVisible();
    await expect(card(todo, hot)).toBeVisible();
    await expect(card(todo, "Clean the rollers")).toHaveCount(0);
    await expect
      .poll(async () => {
        const answer = await api.get(`${base}/issue-views`);
        return ((await answer.json()) as { views: { name: string; filter: { match: string } }[] }).views;
      })
      .toEqual([
        expect.objectContaining({ name: "Hot or toner", filter: expect.objectContaining({ match: "any" }) }),
      ]);

    // Hand it to the workspace's agent via the optional Delegation & AI drawer: its session shows working, then done.
    await card(todo, hot).getByRole("link", { name: hot }).click();
    await page.getByRole("button", { name: t("work", "delegationDrawer.title") }).click();
    await page.getByRole("button", { name: t("work", "issue.handTo", { name: "Quill" }) }).click();
    const session = page.getByRole("region", { name: t("work", "session.title") });
    await expect(session.getByText(t("work", "session.trigger.ask"), { exact: false })).toBeVisible();
    await expect(session.getByText(t("work", "session.state.complete"))).toBeVisible({ timeout: 30_000 });
    await expect(
      page
        .getByRole("region", { name: t("work", "issue.activity") })
        .getByText(t("work", "event.delegated", { who: owner.name, to: "Quill" })),
    ).toBeVisible();
  });
});
