// The calendar and the routines end to end, against the real server and its runtime with the fake model.
// A weekly series is made from the header, shows on the same weekday a week later, and is cut from that
// occurrence on. With an agent: its routine answers in the owner's direct conversation, a future run is
// skipped from the calendar, an event is dragged to another day and put back, and the agent's proposal is
// picked in the conversation and lands on the calendar. A routine written in the page runs by hand, and its
// history shows the finished run with a way into the conversation the agent answered in. An edit saved as a
// draft is tested without changing anything, published as the next version, and a failing run tells the owner
// in their direct conversation.
import type { APIRequestContext, Locator } from "@playwright/test";
import { expect, type Text, test } from "./fixtures.ts";
import { dayRegion, principalAgent } from "./helpers.ts";

async function occurrences(api: APIRequestContext, workspaceId: string, title: string, from: Date, to: Date) {
  const answer = await api.get(
    `/api/v1/workspaces/${workspaceId}/calendar?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`,
  );
  expect(answer.ok()).toBe(true);
  const { events } = (await answer.json()) as { events: { title: string; start: string }[] };
  return events.filter((event) => event.title === title).length;
}

const weekday = (t: Text, locale: string | undefined, at: Date) =>
  t("work", "cal.repeat.weekly", {
    day: new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
      new Date(Date.UTC(2026, 10, 1 + at.getDay(), 12)),
    ),
  });

test.describe("the calendar", () => {
  test("a weekly series shows a week later, and is cut from that occurrence on", async ({
    page,
    locale,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Calendar Journey" });
    const title = "Press calibration";
    const today = new Date();
    const nextWeek = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/calendar`);

    await page.getByRole("button", { name: t("work", "week.new") }).click();
    const dialog = page.getByRole("dialog", { name: t("work", "cal.new.title") });
    await dialog.getByRole("textbox", { name: t("work", "cal.field.title") }).fill(title);
    await dialog.getByRole("combobox", { name: t("work", "cal.field.repeat") }).click();
    await page.getByRole("option", { name: weekday(t, locale, today) }).click();
    await dialog.getByRole("button", { name: t("work", "cal.create") }).click();
    await expect(page.getByText(t("work", "cal.created", { title }), { exact: true })).toBeVisible();
    await expect(
      dayRegion(page, locale, today).getByRole("button", { name: new RegExp(title) }),
    ).toBeVisible();

    // A week later, the same weekday has it too.
    await page.getByRole("button", { name: t("work", "cal.next.week") }).click();
    const later = dayRegion(page, locale, nextWeek).getByRole("button", { name: new RegExp(title) });
    await expect(later).toBeVisible();

    // Cut the series from there on: next week's goes, this week's stays.
    await later.click();
    const open = page.getByRole("dialog", { name: title });
    await expect(open.getByText(weekday(t, locale, today))).toBeVisible();
    await open.getByRole("radio", { name: t("work", "cal.scope.following") }).click();
    await open.getByRole("button", { name: t("work", "cal.delete") }).click();
    await expect(page.getByText(t("work", "cal.deleted"), { exact: true })).toBeVisible();
    await expect(
      dayRegion(page, locale, nextWeek).getByRole("button", { name: new RegExp(title) }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: t("work", "cal.today") }).click();
    await expect(
      dayRegion(page, locale, today).getByRole("button", { name: new RegExp(title) }),
    ).toBeVisible();

    const api = await apiAs(owner);
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    expect(
      await occurrences(api, owner.workspace.id, title, start, new Date(start.getTime() + 86_400_000)),
    ).toBe(1);
    expect(
      await occurrences(
        api,
        owner.workspace.id,
        title,
        nextWeek,
        new Date(nextWeek.getTime() + 21 * 86_400_000),
      ),
    ).toBe(0);
  });
  test("an agent's routine answers in the direct conversation, a run is skipped, an event is dragged back and forth, and a proposal is picked", async ({
    page,
    locale,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    test.setTimeout(90_000);
    const owner = await seedUser({ workspace: "Calendar Agents Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    const { id: agentId, handle } = await principalAgent(api, owner, { channelIds: [general] });

    // A routine that answers in a thread of its own in the direct conversation, every day late in the evening.
    const made = await api.post(`${base}/routines`, {
      data: {
        name: "Evening note",
        agentId,
        prompt: "Write the bluebird note.",
        triggers: [{ kind: "schedule", rule: { freq: "daily", times: ["23:30"], timezone: "UTC" } }],
        target: { kind: "conversation" },
        active: true,
      },
    });
    expect(made.ok()).toBe(true);
    const routineId = ((await made.json()) as { id: string }).id;
    expect((await api.post(`${base}/routines/${routineId}/run`, { data: {} })).ok()).toBe(true);
    await signIn(owner);
    // The thread lists among the Principal Agent's once the agent answers in it, and opens from there.
    await page.goto(`/workspace/${owner.workspace.id}/agent`);
    const thread = page
      .getByRole("region", { name: t("shell", "scout.conversations") })
      .getByRole("link", { name: /bluebird note/ });
    await thread.click({ timeout: 60_000 });
    await expect(page).toHaveURL(new RegExp(`/workspace/${owner.workspace.id}/agent/[^/]+$`));
    // The agent's own answer, not the routine's prompt: only a message the agent wrote counts.
    await expect(
      page
        .locator('article[data-author="agent"]')
        .getByText(/bluebird note/)
        .first(),
    ).toBeVisible({
      timeout: 60_000,
    });

    // Its next run is on the calendar: skipped from there, it shows struck through.
    await page.goto(`/workspace/${owner.workspace.id}/calendar`);
    await page
      .getByRole("button", { name: t("work", "cal.viewIs", { view: t("work", "cal.view.week") }) })
      .click();
    await page.getByRole("menuitemradio", { name: t("work", "cal.view.agenda") }).click();
    const run = page
      .getByRole("button", { name: t("work", "week.routineAt", { name: "Evening note" }) })
      .first();
    await run.click();
    const runDialog = page.getByRole("dialog", { name: "Evening note" });
    await runDialog.getByRole("button", { name: t("work", "run.skip") }).click();
    await expect(page.getByText(t("work", "run.skipDone"), { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: t("work", "cal.runSkipped", { name: "Evening note" }) }).first(),
    ).toBeVisible();

    // An event dragged from Monday to Tuesday of this week, then put back with Undo.
    const now = new Date();
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
    const tuesday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 1);
    const at = (day: Date, hour: number) =>
      new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour).toISOString();
    const event = await api.post(`${base}/calendar/events`, {
      data: { title: "Proof review", start: at(monday, 10), end: at(monday, 11) },
    });
    expect(event.ok()).toBe(true);
    await page
      .getByRole("button", { name: t("work", "cal.viewIs", { view: t("work", "cal.view.agenda") }) })
      .click();
    await page.getByRole("menuitemradio", { name: t("work", "cal.view.week") }).click();
    const proof = (day: Date) => dayRegion(page, locale, day).getByRole("button", { name: /Proof review/ });
    await proof(monday).dragTo(dayRegion(page, locale, tuesday));
    await expect(proof(tuesday)).toBeVisible();
    await expect(proof(monday)).toHaveCount(0);
    await page.getByRole("button", { name: t("work", "cal.undo") }).click();
    await expect(
      page.getByText(t("work", "cal.movedBack", { title: "Proof review" }), { exact: true }),
    ).toBeVisible();
    await expect(proof(monday)).toBeVisible();

    // The agent proposes two times in #general; the owner picks the second there and it lands on the calendar.
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const later = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2);
    const offer = {
      title: "Supplier sync",
      start: at(tomorrow, 15),
      end: at(tomorrow, 16),
      alternatives: [{ start: at(later, 9), end: at(later, 10) }],
      handles: [],
    };
    const asked = await api.post(`${base}/channels/${general}/messages`, {
      data: {
        body: `@${handle} [[tool:propose_calendar_event ${JSON.stringify(offer)}]]`,
        clientId: `prop-${Date.now()}`,
      },
    });
    expect(asked.ok()).toBe(true);
    await page.goto(`/workspace/${owner.workspace.id}/channel/${general}`);
    const card = page.getByRole("article", { name: "Supplier sync" });
    const picks = card.getByRole("button", {
      name: new RegExp(`^${t("work", "prop.pick", { time: "" }).trim()}`),
    });
    await expect(picks).toHaveCount(2, { timeout: 60_000 });
    await picks.nth(1).click();
    await expect(
      page.getByText(t("work", "prop.picked", { title: "Supplier sync" }), { exact: true }),
    ).toBeVisible();
    await expect(
      card.getByText(new RegExp(t("work", "prop.state.confirmed", { time: "" }).trim())),
    ).toBeVisible();
    const { events } = (await (
      await api.get(
        `${base}/calendar?from=${encodeURIComponent(at(tomorrow, 0))}&to=${encodeURIComponent(at(later, 23))}`,
      )
    ).json()) as { events: { title: string; start: string }[] };
    expect(events.filter((each) => each.title === "Supplier sync").map((each) => each.start)).toEqual([
      at(later, 9),
    ]);
  });
});

test.describe("the routines", () => {
  // The run goes through the runtime: more than the usual 30 s on a busy machine.
  test.setTimeout(90_000);

  test("a routine written here runs by hand and shows its finished run", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Routine Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    await principalAgent(api, owner, { channelIds: [general] });
    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/routines`);

    await expect(page.getByText(t("work", "recur.empty.title"))).toBeVisible();
    await page
      .getByRole("button", { name: t("work", "recur.new") })
      .first()
      .click();
    const form = page.getByRole("form", { name: t("work", "recur.new") });
    await form.getByRole("textbox", { name: t("work", "recur.form.name") }).fill("Paper count");
    await form
      .getByRole("textbox", { name: t("work", "recur.form.instruction") })
      .fill("Count the paper left.");
    await form.getByRole("combobox", { name: t("work", "recur.form.trigger") }).click();
    await page.getByRole("option", { name: t("work", "recur.form.trigger.webhook") }).click();
    await form.getByRole("button", { name: t("work", "recur.form.create") }).click();
    await expect(
      page.getByText(t("work", "recur.form.created", { name: "Paper count" }), { exact: true }),
    ).toBeVisible();

    // The new routine opens, off until someone turns it on.
    const routine = page.getByRole("region", { name: "Paper count" });
    await expect(routine.getByRole("switch", { name: t("work", "recur.on") })).not.toBeChecked();
    await routine.getByRole("button", { name: t("work", "recur.runNow") }).click();
    await expect(
      page.getByText(t("work", "recur.started", { name: "Paper count" }), { exact: true }),
    ).toBeVisible();
    const runs = routine.getByRole("list", { name: t("work", "recur.runs") });
    await expect(runs.getByText(t("work", "recur.status.ok"), { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    // The run opens on how it started and the conversation it happened in.
    await runs.getByRole("link").first().click();
    const run = page.getByRole("group", { name: t("work", "recur.run.title") });
    await expect(run.getByText(t("work", "recur.via.manual"), { exact: true })).toBeVisible();
    await expect(run.getByRole("link", { name: t("work", "recur.run.session") })).toHaveAttribute(
      "href",
      new RegExp(`/workspace/${owner.workspace.id}/(channel|threads)/`),
    );
  });
  test("an edit is tested on its draft, published as the next version, and a failure alerts the owner", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Routine Versions Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    const { id: agentId } = await principalAgent(api, owner, { channelIds: [general] });
    const created = await api.post(`${base}/routines`, {
      data: {
        name: "Paper count",
        agentId,
        prompt: "Count the paper left.",
        triggers: [{ kind: "webhook" }],
        target: { kind: "dm" },
        policy: {
          missed: "once",
          missedWindowMin: 60,
          overlap: "skip",
          maxCostUsd: 2,
          maxSteps: 12,
          maxMinutes: 30,
          retries: 0,
          pauseAfterFailures: 3,
          alert: "dm",
          review: false,
        },
      },
    });
    expect(created.ok()).toBe(true);
    const routineId = ((await created.json()) as { id: string }).id;
    const published = async () => {
      const { routines } = (await (await api.get(`${base}/routines`)).json()) as {
        routines: { id: string; version: number; prompt: string }[];
      };
      return routines.find((routine) => routine.id === routineId);
    };
    // A routine's run has no requester, so the Principal Agent's write is one that needs nobody: an issue.
    const filed = async () => {
      const { issues } = (await (await api.get(`${base}/issues`)).json()) as { issues: { title: string }[] };
      return issues.filter((issue) => issue.title === "Paper is low.").length;
    };
    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/routines`);
    await page.getByRole("link", { name: "Paper count" }).click();
    const routine = page.getByRole("region", { name: "Paper count" });
    const edit = async () => {
      await routine.getByRole("button", { name: t("work", "recur.edit") }).click();
      return page.getByRole("form", { name: t("work", "recur.editTitle", { name: "Paper count" }) });
    };
    const instruction = (form: Locator) =>
      form.getByRole("textbox", { name: t("work", "recur.form.instruction") });

    // The edit is kept as a draft: what's published stays as it was.
    let form = await edit();
    const issue = JSON.stringify({ title: "Paper is low." });
    await instruction(form).fill(`Tell the team. [[tool:create_issue ${issue}]]`);
    await form.getByRole("button", { name: t("work", "recur.form.saveDraft") }).click();
    await expect(
      page.getByText(t("work", "recur.form.draftSaved", { name: "Paper count" }), { exact: true }),
    ).toBeVisible();
    await expect(routine.getByText(t("work", "recur.draft"), { exact: true })).toBeVisible();

    // The draft is tested: the agent runs, the issue is only recorded as what it would do.
    await routine.getByRole("button", { name: t("work", "recur.more") }).click();
    await page.getByRole("menuitem", { name: t("work", "recur.test") }).click();
    const testing = page.getByRole("form", { name: t("work", "recur.testTitle", { name: "Paper count" }) });
    await expect(testing.getByRole("radio", { name: t("work", "recur.testDraft") })).toBeChecked();
    await testing.getByRole("button", { name: t("work", "recur.testStart") }).click();
    // Back on the routine, the test is its newest run; it opens on what it would do.
    const runs = routine.getByRole("list", { name: t("work", "recur.runs") });
    const newest = runs.getByRole("listitem").first();
    await expect(newest.getByText(t("work", "recur.status.ok"), { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await newest.getByRole("link").click();
    const testRun = page.getByRole("group", { name: t("work", "recur.run.title") });
    await expect(testRun.getByText(t("work", "recur.via.test"), { exact: true })).toBeVisible();
    await expect(page.getByText(t("work", "recur.run.wouldDo"), { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Paper count" }).click();
    expect(await filed()).toBe(0);
    expect(await published()).toMatchObject({ version: 1, prompt: "Count the paper left." });

    // Published, the draft becomes version 2.
    form = await edit();
    await form.getByRole("button", { name: t("work", "recur.form.publish") }).click();
    await expect(
      page.getByText(t("work", "recur.form.published", { name: "Paper count", n: 2 }), { exact: true }),
    ).toBeVisible();
    await expect(routine.getByText(t("work", "recur.draft"), { exact: true })).toHaveCount(0);
    expect((await published())?.version).toBe(2);

    // A version whose step fails: the run fails and the owner is told in their conversation with the agent.
    form = await edit();
    await instruction(form).fill("Count it. [[fail]]");
    await form.getByRole("button", { name: t("work", "recur.form.publish") }).click();
    await expect(
      page.getByText(t("work", "recur.form.published", { name: "Paper count", n: 3 }), { exact: true }),
    ).toBeVisible();
    await routine.getByRole("button", { name: t("work", "recur.runNow") }).click();
    await expect(
      runs.getByRole("listitem").first().getByText(t("work", "recur.status.failed"), { exact: true }),
    ).toBeVisible({
      timeout: 60_000,
    });
    // The alert is the agent's message in the owner's direct conversation with it. The Principal Agent's place
    // shows its threads only (its DM address redirects there), so the alert is read where it is written.
    const { dms } = (await (await api.get(`${base}/dms`)).json()) as {
      dms: { channelId: string; with: { type: string; id: string } }[];
    };
    const dm = dms.find((d) => d.with.type === "agent" && d.with.id === agentId)?.channelId ?? "";
    const alerts = async () => {
      const { messages } = (await (await api.get(`${base}/channels/${dm}/messages`)).json()) as {
        messages: { author: { type: string; id: string }; meta: { bodyTemplate?: string } }[];
      };
      return messages
        .filter((m) => m.author.type === "agent" && m.author.id === agentId)
        .map((m) => m.meta.bodyTemplate)
        .filter((template) => template?.startsWith("routine."));
    };
    await expect.poll(alerts, { timeout: 30_000 }).toEqual(["routine.failed"]);
  });
});
