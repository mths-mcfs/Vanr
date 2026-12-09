import { describe, expect, test } from "bun:test";

// The fixtures are in UTC: the screens read them in the same zone wherever the tests run.
process.env.TZ = "UTC";

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { FakeSectors } from "../../sectors/fake-sectors.test.ts";
import { readLimit } from "../limits.ts";

const ROUTINES = "/workspace/workspace_birchwood/routines";
type App = Awaited<ReturnType<typeof renderApp>>;
const row = (name: string) => screen.getByRole("link", { name }).closest("li") as HTMLElement;

/** Opens a routine from the list: its own view, on the same screen. */
async function openRoutine(app: App, name: string) {
  await app.user.click(await screen.findByRole("link", { name }));
  return within(await screen.findByRole("region", { name }));
}

/** Opens the form of a new routine. */
async function newRoutine(app: App) {
  await app.user.click(await screen.findByRole("button", { name: "New routine" }));
  return within(await screen.findByRole("form", { name: "New routine" }));
}

describe("the routines", () => {
  test("one group per sector, each routine with when it runs and how its last run went", async () => {
    const server = newServer();
    new FakeSectors(server);
    const digest = server.work.routines.find((each) => each.id === "rtn_digest");
    if (digest !== undefined) digest.sectorId = "sec_print";
    await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const print = within(await screen.findByRole("list", { name: "Print" }));
    expect(print.getByRole("link", { name: "Morning digest" })).toBeDefined();
    expect(print.getByText("Every day at 09:00")).toBeDefined();
    expect(print.getByText(/^Done /)).toBeDefined();
    expect(print.getByRole("switch", { name: "Run Morning digest" })).toBeDefined();
    const none = within(screen.getByRole("list", { name: "Not in a sector" }));
    expect(none.getByRole("link", { name: "Invoice watcher" })).toBeDefined();
    expect(none.getByText("When its web address is called")).toBeDefined();
    expect(none.getByText("Hasn't run yet")).toBeDefined();
    // The list names no agent: routines belong to sectors.
    expect(screen.queryByText("Tally") === null).toBe(true);
  });

  test("a routine opens on its own: what it does and when, its schedule, its steps and its runs", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = await openRoutine(app, "Morning digest");
    expect(digest.getByRole("heading", { level: 1, name: "Morning digest" })).toBeDefined();
    expect(digest.getByText("Every day at 09:00. In a direct conversation with the agent.")).toBeDefined();
    expect(digest.getByRole("switch", { name: "On" })).toBeDefined();
    // Its one trigger and where it answers are said once, in the sentence under its name.
    const schedule = within(digest.getByRole("group", { name: "Schedule and trigger" }));
    expect(schedule.getByText("Next run")).toBeDefined();
    expect(schedule.queryByText("Every day at 09:00") === null).toBe(true);
    const steps = within(digest.getByRole("group", { name: "Steps" }));
    expect(steps.getByText("Sum up yesterday's print queue.")).toBeDefined();
    expect(steps.queryByText("In a direct conversation with the agent") === null).toBe(true);
    const runs = within(digest.getByRole("list", { name: "Recent runs" }));
    expect(runs.getByText("Three jobs printed, one waiting for paper.")).toBeDefined();
    expect(runs.getByText("Done")).toBeDefined();
    // Its address keeps it: back goes to the list.
    expect(app.address()).toBe("/workspace/workspace_birchwood/routines?routine=rtn_digest");
    await app.user.click(digest.getByRole("link", { name: "Routines" }));
    expect(await screen.findByRole("button", { name: "New routine" })).toBeDefined();
  });

  test("run now: it starts, and its run opens with a way into the conversation", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = await openRoutine(app, "Morning digest");
    await app.user.click(digest.getByRole("button", { name: "Run now" }));
    expect(await screen.findByText("Morning digest started")).toBeDefined();
    const runs = within(await digest.findByRole("list", { name: "Recent runs" }));
    await waitFor(() => expect(runs.getAllByRole("link").length).toBe(2));
    expect(
      digest.getByText("Up to $2.00 a run. The last 3 runs cost $0.12 on average, $0.30 at most."),
    ).toBeDefined();
    await app.user.click(runs.getAllByRole("link")[0] as HTMLElement);
    const run = within(await screen.findByRole("group", { name: "Run" }));
    expect(run.getByText("Started by hand")).toBeDefined();
    expect(run.getByRole("link", { name: "Open the conversation" })).toBeDefined();
  });

  test("an admin turns another person's routine on, and deletes one after confirming", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("switch", { name: "Run Invoice watcher" }));
    expect(await screen.findByText("Invoice watcher turned on")).toBeDefined();
    expect(app.server.work.routines.find((each) => each.id === "rtn_invoices")?.active).toBe(true);
    const digest = await openRoutine(app, "Morning digest");
    await app.user.click(digest.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Morning digest?" }));
    await app.user.click(confirm.getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Morning digest deleted")).toBeDefined();
    expect(await screen.findByRole("link", { name: "Invoice watcher" })).toBeDefined();
    expect(screen.queryByRole("link", { name: "Morning digest" }) === null).toBe(true);
  });

  test("a routine answering in a channel the person can't open can't be duplicated", async () => {
    const server = newServer();
    const watcher = server.work.routines.find((each) => each.id === "rtn_invoices");
    if (watcher !== undefined) watcher.target = { kind: "channel", channelId: "ch_hidden" };
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const opened = await openRoutine(app, "Invoice watcher");
    expect(opened.getByText(/In a channel you can't open\./)).toBeDefined();
    await app.user.click(opened.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Duplicate" }) === null).toBe(true);
    await app.user.keyboard("{Escape}");
    await app.user.click(opened.getByRole("link", { name: "Routines" }));
    const digest = await openRoutine(app, "Morning digest");
    await app.user.click(digest.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    expect(await screen.findByText("Copy of Morning digest created, paused")).toBeDefined();
  });

  test("a member sees a routine of a channel they read, but can't run, pause or delete it, nor see its cost", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_iris" });
    await screen.findByRole("link", { name: "Invoice watcher" });
    // Ana's routine answers in her own conversation with the agent: Íris doesn't see it.
    expect(screen.queryByRole("link", { name: "Morning digest" }) === null).toBe(true);
    expect(within(row("Invoice watcher")).queryByRole("switch") === null).toBe(true);
    expect(within(row("Invoice watcher")).getByText("Paused")).toBeDefined();
    const watcher = await openRoutine(app, "Invoice watcher");
    expect(watcher.queryByRole("switch") === null).toBe(true);
    expect(watcher.queryByRole("button", { name: "Run now" }) === null).toBe(true);
    expect(watcher.queryByRole("button", { name: "Edit" }) === null).toBe(true);
    expect(await watcher.findByRole("list", { name: "Recent runs" })).toBeDefined();
    expect(watcher.queryByText("What it costs") === null).toBe(true);
  });

  test("an admin who isn't in a private channel can't duplicate the routine that answers there", async () => {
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
    const watcher = server.work.routines.find((each) => each.id === "rtn_invoices");
    if (watcher !== undefined) watcher.target = { kind: "channel", channelId: "ch_board" };
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_jonas", server });
    const opened = await openRoutine(app, "Invoice watcher");
    await app.user.click(opened.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Duplicate" }) === null).toBe(true);
  });

  test("a double click on run now runs it once", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = await openRoutine(app, "Morning digest");
    const runNow = digest.getByRole("button", { name: "Run now" });
    const before = app.server.work.runs.length;
    fireEvent.click(runNow);
    fireEvent.click(runNow);
    expect(await screen.findByText("Morning digest started")).toBeDefined();
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "runRoutine").length).toBeGreaterThan(0),
    );
    const keys = new Set(
      app.server.calls.filter((call) => call.method === "runRoutine").map((call) => call.params.key),
    );
    expect(keys.size).toBe(1);
    expect(app.server.work.runs.length).toBe(before + 1);
  });

  test("a run now that failed is retried with the same key, so a run the server took isn't doubled", async () => {
    const server = newServer();
    server.force("runRoutine", { kind: "error", status: 500, code: "internal" });
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const digest = await openRoutine(app, "Morning digest");
    const runNow = digest.getByRole("button", { name: "Run now" });
    await app.user.click(runNow);
    const sent = () => app.server.calls.filter((call) => call.method === "runRoutine");
    await waitFor(() => expect(sent().length).toBe(1));
    await waitFor(() => expect((runNow as HTMLButtonElement).disabled).toBe(false));
    await app.user.click(runNow);
    expect(await screen.findByText("Morning digest started")).toBeDefined();
    expect(sent().length).toBe(2);
    expect(sent()[1]?.params.key).toBe(sent()[0]?.params.key);
    // The next intent is a new one.
    await app.user.click(runNow);
    await waitFor(() => expect(sent().length).toBe(3));
    expect(sent()[2]?.params.key === sent()[0]?.params.key).toBe(false);
  });

  test("the same key on two routines runs each of them", async () => {
    const original = crypto.randomUUID.bind(crypto);
    crypto.randomUUID = () => "00000000-0000-4000-8000-000000000000";
    try {
      const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
      const before = app.server.work.runs.length;
      const digest = await openRoutine(app, "Morning digest");
      await app.user.click(digest.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(app.server.work.runs.length).toBe(before + 1));
      await app.user.click(digest.getByRole("link", { name: "Routines" }));
      const watcher = await openRoutine(app, "Invoice watcher");
      await app.user.click(watcher.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(app.server.work.runs.length).toBe(before + 2));
    } finally {
      crypto.randomUUID = original;
    }
  });

  test("a limit is digits with the language's own decimal mark", () => {
    const cost = { key: "maxCostUsd", min: 0.01, max: 100_000, step: "any" } as const;
    // English writes a point; a comma is a thousands separator, so no amount at all.
    expect(readLimit("1.5", cost, ".")).toBe(1.5);
    expect(readLimit("1,5", cost, ".")).toBeUndefined();
    expect(readLimit("10,000", cost, ".")).toBeUndefined();
    expect(readLimit("1,000", cost, ".")).toBeUndefined();
    // Portuguese writes a comma; a point there is the thousands separator.
    expect(readLimit("1,5", cost, ",")).toBe(1.5);
    expect(readLimit("1,50", cost, ",")).toBe(1.5);
    expect(readLimit("1.5", cost, ",")).toBeUndefined();
    expect(readLimit("1.000", cost, ",")).toBeUndefined();
    for (const mark of [".", ","] as const) {
      expect(readLimit("0x10", cost, mark)).toBeUndefined();
      expect(readLimit("1e1", cost, mark)).toBeUndefined();
      expect(readLimit("1.000.5", cost, mark)).toBeUndefined();
    }
    // A count is digits only.
    const steps = { key: "maxSteps", min: 1, max: 50, step: 1 } as const;
    expect(readLimit("12", steps, ".")).toBe(12);
    expect(readLimit("1,0", steps, ",")).toBeUndefined();
    expect(readLimit("12.0", steps, ".")).toBeUndefined();
  });

  test("a cost written with a thousands separator is refused, a point is the decimal mark", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app);
    await app.user.click(form.getByText("Limits"));
    const cost = form.getByRole("textbox", { name: "Most it may spend per run (USD)" });
    await app.user.clear(cost);
    await app.user.type(cost, "10,000");
    expect(
      form.getByText("An amount from 0.01 to 100, written like 1.50, with no thousands separator."),
    ).toBeDefined();
    await app.user.clear(cost);
    await app.user.type(cost, "1,5");
    expect(form.getByText(/^An amount from 0.01 to 100/)).toBeDefined();
    await app.user.clear(cost);
    await app.user.type(cost, "1.5");
    expect(form.queryByText(/^An amount from/) === null).toBe(true);
  });

  test("the limits keep what is typed until the routine is sent", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app);
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "Limits");
    await app.user.type(form.getByRole("textbox", { name: "Instruction" }), "Do it.");
    await app.user.click(form.getByRole("combobox", { name: "Runs" }));
    await app.user.click(await screen.findByRole("option", { name: "When a web address is called" }));
    const cost = "Most it may spend per run (USD)";
    expect(form.queryByRole("textbox", { name: cost }) === null).toBe(true);
    await app.user.click(form.getByText("Limits"));
    expect(
      form.getByText("Dollars, with up to two decimals after a point: 1.50. No thousands separator."),
    ).toBeDefined();
    const field = (name: string) => form.getByRole("textbox", { name });
    for (const [name, value] of [
      [cost, "1.5"],
      ["Most minutes per run", "45"],
    ] as const) {
      await app.user.clear(field(name));
      await app.user.type(field(name), value);
      expect((field(name) as HTMLInputElement).value).toBe(value);
    }
    // Closing the row and opening it again keeps what was typed.
    await app.user.click(form.getByText("Limits"));
    expect(form.queryByRole("textbox", { name: cost }) === null).toBe(true);
    await app.user.click(form.getByText("Limits"));
    expect((field(cost) as HTMLInputElement).value).toBe("1.5");
    expect((field("Most minutes per run") as HTMLInputElement).value).toBe("45");
    // A limit that can't be sent keeps the row open, so its reason stays in sight.
    await app.user.clear(field("Most steps per run"));
    await app.user.type(field("Most steps per run"), "0.25");
    expect(form.getByText("A number from 1 to 50.")).toBeDefined();
    expect(form.getByRole("button", { name: "Create routine" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(form.getByText("Limits"));
    expect(form.getByText("A number from 1 to 50.")).toBeDefined();
    await app.user.clear(field("Most steps per run"));
    await app.user.type(field("Most steps per run"), "20");
    // Sent with the row closed: the values are the ones typed.
    await app.user.click(form.getByText("Limits"));
    expect(form.queryByRole("textbox", { name: cost }) === null).toBe(true);
    await app.user.click(form.getByRole("button", { name: "Create routine" }));
    expect(await screen.findByText("Limits created")).toBeDefined();
    const made = app.server.work.routines.find((routine) => routine.name === "Limits");
    expect([made?.policy.maxCostUsd, made?.policy.maxMinutes, made?.policy.maxSteps]).toEqual([1.5, 45, 20]);
  });

  test("a webhook's secret is made and shown once", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_jonas" });
    const watcher = await openRoutine(app, "Invoice watcher");
    expect(watcher.getByText("https://vanr.test/api/v1/hooks/routines/rtn_invoices")).toBeDefined();
    expect(watcher.getByText("None yet: calls are refused")).toBeDefined();
    await app.user.click(watcher.getByRole("button", { name: "Make a secret" }));
    const dialog = within(await screen.findByRole("dialog", { name: "The webhook's secret" }));
    expect(dialog.getByText(/^whsec_/)).toBeDefined();
    expect(dialog.getByText(/won't be shown again/)).toBeDefined();
  });

  test("a new routine reads its schedule back before it is created, and starts paused", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app);
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "Paper check");
    await app.user.type(form.getByRole("textbox", { name: "Instruction" }), "Count the paper left.");
    await app.user.type(form.getByRole("textbox", { name: "Schedule" }), "every day at 9am");
    expect(await form.findByText(/^Every day at 09:00\. Next run /)).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Create routine" }));
    expect(await screen.findByText("Paper check created")).toBeDefined();
    expect(app.server.work.routines.find((routine) => routine.name === "Paper check")?.active).toBe(false);
    // The new routine opens.
    expect(await screen.findByRole("region", { name: "Paper check" })).toBeDefined();
  });

  test("a schedule that isn't understood holds the routine back", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app);
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "Odd");
    await app.user.type(form.getByRole("textbox", { name: "Instruction" }), "Do it.");
    await app.user.type(form.getByRole("textbox", { name: "Schedule" }), "whenever the moon is full");
    expect(await form.findByText(/That schedule wasn't understood/)).toBeDefined();
    expect(form.getByRole("button", { name: "Create routine" }).hasAttribute("disabled")).toBe(true);
  });

  test("with no agent to set to work, a new routine can't be started", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.reachable = false;
    await renderApp({ path: ROUTINES, signedInAs: "usr_iris", server });
    expect(await screen.findByText(/Routines need an agent you can talk to/)).toBeDefined();
    expect(screen.getByRole("button", { name: "New routine" }).hasAttribute("disabled")).toBe(true);
  });

  test("no routines yet: what a routine is", async () => {
    const server = newServer();
    server.work.routines = [];
    await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No routines yet")).toBeDefined();
  });

  test("a list that did not load says so and loads on retry", async () => {
    const server = newServer();
    server.force("listRoutines", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The routines could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "Morning digest" })).toBeDefined();
  });
  test("a run with nothing to say says so in the person's language, and the instruction shows in full", async () => {
    const server = newServer();
    server.work.runs.unshift({
      ...(server.work.runs[0] as (typeof server.work.runs)[number]),
      id: "rrun_quiet",
      summary: null,
      summaryKey: "routines.run.silent",
      status: "silent",
    });
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined) digest.prompt = "Line one\nLine two\nLine three\nLine four is the end";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const opened = await openRoutine(app, "Morning digest");
    expect(await opened.findByText("The agent had nothing to report.")).toBeDefined();
    const steps = within(opened.getByRole("group", { name: "Steps" }));
    expect(steps.getByText(/Line one Line two Line three Line four is the end/)).toBeDefined();
  });

  test("a schedule that couldn't be checked says so and checks again on retry", async () => {
    const server = newServer();
    server.force("parseRoutineSchedule", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await newRoutine(app);
    await app.user.type(form.getByRole("textbox", { name: "Schedule" }), "every day at 9am");
    expect(await form.findByText("The schedule couldn't be checked.")).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Retry" }));
    expect(await form.findByText(/^Every day at 09:00\. Next run /)).toBeDefined();
  });
  test("a time with impossible minutes isn't taken as a schedule", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app);
    await app.user.type(form.getByRole("textbox", { name: "Schedule" }), "every day at 09:99");
    expect(await form.findByText(/That schedule wasn't understood/)).toBeDefined();
  });
});
