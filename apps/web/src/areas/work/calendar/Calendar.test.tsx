import { describe, expect, test } from "bun:test";

// The fixtures are in UTC: the screens read them in the same zone wherever the tests run.
process.env.TZ = "UTC";

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";

const CALENDAR = "/workspace/workspace_birchwood/calendar";
const day = (name: RegExp) => screen.getByRole("region", { name });

/** The views are one menu button that names the open one. */
async function chooseView(app: Awaited<ReturnType<typeof renderApp>>, view: string) {
  await app.user.click(screen.getByRole("button", { name: /^View: / }));
  await app.user.click(await screen.findByRole("menuitemradio", { name: view }));
}

/** Connecting calendars is a sub-view, opened from the screen's "more" menu. */
async function openConnect(app: Awaited<ReturnType<typeof renderApp>>) {
  await screen.findByRole("region", { name: /^Thursday/ });
  await app.user.click(screen.getByRole("button", { name: "More" }));
  await app.user.click(await screen.findByRole("menuitem", { name: "Connect calendars" }));
  return within(await screen.findByRole("region", { name: "Connect calendars" }));
}

describe("the week", () => {
  test("each day holds its events, due issues and routine runs; proposals wait above", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    // The page's name is for assistive tech only; the range shows beside previous, today and next.
    await screen.findByRole("heading", { level: 1, name: "Calendar" });
    expect(screen.getByText("Nov 9 – Nov 15, 2026")).toBeDefined();
    expect(within(day(/^Thursday/)).getByRole("button", { name: /Print run review/ })).toBeDefined();
    expect(
      within(day(/^Wednesday/)).getByRole("link", { name: "Due: #1 Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(within(day(/^Sunday/)).getByRole("button", { name: /Routine: Morning digest/ })).toBeDefined();
    expect(day(/^Saturday/).getAttribute("aria-current")).toBe("date");
    // Each proposal is one row: what and when, with its action; opened, it gives the reason and a dismiss.
    const proposal = within(
      within(screen.getByRole("group", { name: "Proposed times" })).getByRole("article", {
        name: "Paper supplier call",
      }),
    );
    expect(proposal.getByText("Scout proposes a time")).toBeDefined();
    expect(proposal.getByText(/Fri, Nov 13/)).toBeDefined();
    expect(proposal.queryByText("They answer before noon on Fridays.") === null).toBe(true);
    await app.user.click(proposal.getByRole("button", { name: "More about Paper supplier call" }));
    expect(proposal.getByText("They answer before noon on Fridays.")).toBeDefined();
    expect(proposal.getByRole("button", { name: "Dismiss" })).toBeDefined();
  });

  test("a proposal added to the calendar becomes an event on its day", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    const proposal = within(await screen.findByRole("group", { name: "Proposed times" }));
    await app.user.click(proposal.getByRole("button", { name: "Add to calendar" }));
    expect(await screen.findByText("“Paper supplier call” is on the calendar")).toBeDefined();
    await waitFor(() =>
      expect(within(day(/^Friday/)).getByRole("button", { name: /Paper supplier call/ })).toBeDefined(),
    );
    expect(screen.queryByRole("group", { name: "Proposed times" }) === null).toBe(true);
  });

  test("answering one proposal keeps another's buttons waiting while its answer is on its way", async () => {
    const server = newServer();
    const first = server.work.proposals[0];
    if (first !== undefined)
      server.work.proposals.push({ ...first, id: "prp_proof", title: "Proof sign-off", note: null });
    const held = server.hold("confirmCalendarProposal");
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    const proposals = within(await screen.findByRole("group", { name: "Proposed times" }));
    const confirmOf = (title: string) =>
      within(proposals.getByRole("article", { name: title })).getByRole("button", {
        name: "Add to calendar",
      });
    await app.user.click(confirmOf("Paper supplier call"));
    await app.user.click(confirmOf("Proof sign-off"));
    expect((confirmOf("Paper supplier call") as HTMLButtonElement).disabled).toBe(true);
    expect((confirmOf("Proof sign-off") as HTMLButtonElement).disabled).toBe(true);
    held.release();
    expect(await screen.findByText("“Paper supplier call” is on the calendar")).toBeDefined();
    expect(await screen.findByText("“Proof sign-off” is on the calendar")).toBeDefined();
  });

  test("a whole-day event made three hours behind UTC stays on its one day", async () => {
    process.env.TZ = "America/Sao_Paulo";
    try {
      const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
      await app.user.click(await screen.findByRole("button", { name: /^Add an event on Tuesday/ }));
      const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
      await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Stock count");
      await app.user.click(dialog.getByRole("switch", { name: "All day" }));
      await app.user.click(dialog.getByRole("button", { name: "Create event" }));
      expect(await screen.findByText("“Stock count” added")).toBeDefined();
      const made = app.server.work.events.find((event) => event.title === "Stock count");
      expect([made?.startDate, made?.endDate]).toEqual(["2026-11-10", "2026-11-10"]);
      expect(await within(day(/^Tuesday/)).findByRole("button", { name: /Stock count/ })).toBeDefined();
      expect(within(day(/^Wednesday/)).queryByRole("button", { name: /Stock count/ }) === null).toBe(true);
    } finally {
      process.env.TZ = "UTC";
    }
  });

  test("a proposal answered elsewhere leaves the list when this page tries to answer it", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    const proposals = within(await screen.findByRole("group", { name: "Proposed times" }));
    const proposal = app.server.work.proposals.find((each) => each.id === "prp_sync");
    if (proposal !== undefined) proposal.status = "confirmed";
    await app.user.click(proposals.getByRole("button", { name: "Add to calendar" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Proposed times" }) === null).toBe(true));
  });

  test("another week, and back to this one", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(await screen.findByText("Nov 16 – Nov 22, 2026")).toBeDefined();
    expect(
      await screen.findByText("Nothing planned here: no events, routine runs or due issues."),
    ).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Today" }));
    expect(await screen.findByText("Nov 9 – Nov 15, 2026")).toBeDefined();
  });

  test("a weekly series starts at 10:00 on the day picked, and one occurrence is deleted", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    expect((dialog.getByLabelText("Starts") as HTMLInputElement).value).toBe("2026-11-09T10:00");
    expect((dialog.getByLabelText("Ends") as HTMLInputElement).value).toBe("2026-11-09T11:00");
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Press check");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "Every week on Monday");
    await app.user.click(dialog.getByRole("button", { name: "Create event" }));
    expect(await screen.findByText("“Press check” added")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.title === "Press check");
    expect(saved?.rule?.freq).toBe("weekly");
    expect(saved?.rule?.weekdays).toEqual(["MO"]);

    await app.user.click(await within(day(/^Monday/)).findByRole("button", { name: /Press check/ }));
    const open = within(await screen.findByRole("dialog", { name: "Press check" }));
    expect(open.getByText("Every week on Monday")).toBeDefined();
    await app.user.click(open.getByRole("radio", { name: "Only this one" }));
    await app.user.click(open.getByRole("button", { name: "Delete event" }));
    expect(await screen.findByText("Event deleted")).toBeDefined();
    expect(saved?.exdates).toHaveLength(1);
    await waitFor(() =>
      expect(within(day(/^Monday/)).queryByRole("button", { name: /Press check/ }) === null).toBe(true),
    );
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(await within(day(/^Monday/)).findByRole("button", { name: /Press check/ })).toBeDefined();
  });

  test("an event ending before it starts can't be sent", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "New event" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Backwards");
    const ends = dialog.getByLabelText("Ends");
    await app.user.clear(ends);
    await app.user.type(ends, "2026-11-14T09:00");
    expect(dialog.getByText("It has to end after it starts.")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Create event" }).hasAttribute("disabled")).toBe(true);
  });

  test("someone who didn't add an event and isn't in it sees it without a delete", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_iris" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    const open = within(await screen.findByRole("dialog", { name: "Print run review" }));
    expect(open.getByText("Press room")).toBeDefined();
    expect(open.getByText("Everyone in the workspace")).toBeDefined();
    expect(open.queryByRole("button", { name: "Delete event" }) === null).toBe(true);
  });

  test("a week that did not load says so and loads again on retry", async () => {
    const server = newServer();
    server.force("getCalendar", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The calendar could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: /^Thursday/ })).toBeDefined();
  });
  test("a whole-day weekly series shows on its day in the next week too", async () => {
    const server = newServer();
    server.work.events.push(
      server.work.event("workspace_birchwood", {
        id: "evt_fair",
        title: "Trade fair",
        start: "2026-11-10T00:00:00.000Z",
        end: "2026-11-11T00:00:00.000Z",
        allDay: true,
        startDate: "2026-11-10",
        endDate: "2026-11-10",
        rule: { freq: "weekly", weekdays: ["TU"], timezone: "UTC" },
        createdBy: { type: "person", id: "usr_ana" },
      }),
    );
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    expect(
      await within(await screen.findByRole("region", { name: /^Tuesday/ })).findByRole("button", {
        name: /Trade fair/,
      }),
    ).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(await screen.findByText("Nov 16 – Nov 22, 2026")).toBeDefined();
    expect(await within(day(/^Tuesday/)).findByRole("button", { name: /Trade fair/ })).toBeDefined();
  });
  test("a weekly series reads its weekday where the rule lives, not in UTC", async () => {
    const server = newServer();
    // Monday 23:30 in São Paulo is Tuesday 02:30 in UTC, where the page reads it.
    server.work.events.push(
      server.work.event("workspace_birchwood", {
        id: "evt_late",
        title: "Late press check",
        start: "2026-11-10T02:30:00.000Z",
        end: "2026-11-10T03:00:00.000Z",
        rule: { freq: "weekly", weekdays: ["MO"], timezone: "America/Sao_Paulo" },
        createdBy: { type: "person", id: "usr_ana" },
      }),
    );
    await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    expect(
      await within(await screen.findByRole("region", { name: /^Tuesday/ })).findByRole("button", {
        name: /Late press check/,
      }),
    ).toBeDefined();
  });
  test("the new-event form says who sees an event, and Escape gives the focus back to its button", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    const button = await screen.findByRole("button", { name: "New event" });
    await app.user.click(button);
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    expect(dialog.getByText("With no one invited, everyone in the workspace sees it.")).toBeDefined();
    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(document.activeElement === screen.getByRole("button", { name: "New event" })).toBe(true),
    );
  });
});

describe("views and moving things", () => {
  test("the agent's run sits in its day with everything else, and nothing filters people from agents", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    const sunday = within(await screen.findByRole("region", { name: /^Sunday/ }));
    expect(sunday.getByRole("button", { name: /Routine: Morning digest/ })).toBeDefined();
    expect(sunday.queryByRole("heading", { name: "Agents" }) === null).toBe(true);
    expect(within(day(/^Thursday/)).getByRole("button", { name: /Print run review/ })).toBeDefined();
    expect(screen.queryByRole("group", { name: "Show" }) === null).toBe(true);
    // The views are one switch.
    // The views are one menu that shows the open one.
    await app.user.click(screen.getByRole("button", { name: "View: Week" }));
    const views = within(await screen.findByRole("menu"));
    expect(views.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "Day",
      "Week",
      "Month",
      "Agenda",
    ]);
    expect(views.getByRole("menuitemradio", { name: "Week" }).getAttribute("aria-checked")).toBe("true");
  });

  test("the month shows its weeks, and a day's date opens that day by the hour", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await chooseView(app, "Month");
    expect(await screen.findByText("November 2026")).toBeDefined();
    const thursday = within(screen.getByRole("region", { name: "Thursday, November 12" }));
    expect(thursday.getByRole("button", { name: /Print run review/ })).toBeDefined();
    expect(screen.getAllByRole("region", { name: /, (October|November|December) \d+$/ })).toHaveLength(42);
    await app.user.click(thursday.getByRole("button", { name: "12" }));
    expect(await screen.findByText("Thursday, November 12, 2026")).toBeDefined();
    expect(
      within(screen.getByRole("group", { name: "02:00 PM" })).getByRole("button", {
        name: /Print run review/,
      }),
    ).toBeDefined();
    await chooseView(app, "Agenda");
    expect(await screen.findByText("Nov 12 – Nov 25, 2026")).toBeDefined();
    expect(
      within(screen.getByRole("region", { name: "Sunday, November 15" })).getByRole("button", {
        name: /Morning digest/,
      }),
    ).toBeDefined();
  });

  test("in the day view an event dragged to another hour starts on it and keeps its length", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await chooseView(app, "Day");
    expect(await screen.findByText("Saturday, November 14, 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Previous day" }));
    await app.user.click(screen.getByRole("button", { name: "Previous day" }));
    expect(await screen.findByText("Thursday, November 12, 2026")).toBeDefined();
    const review = await within(screen.getByRole("group", { name: "02:00 PM" })).findByRole("button", {
      name: /Print run review/,
    });
    const dataTransfer = { setData: () => undefined, getData: () => "evt_review", effectAllowed: "" };
    const four = screen.getByRole("group", { name: "04:00 PM" });
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(four, { dataTransfer });
    fireEvent.drop(four, { dataTransfer });
    expect(
      await screen.findByText("“Print run review” moved to Thursday, November 12 at 04:00 PM"),
    ).toBeDefined();
    const moved = app.server.work.events.find((event) => event.id === "evt_review");
    expect([moved?.start, moved?.end]).toEqual(["2026-11-12T16:00:00.000Z", "2026-11-12T17:00:00.000Z"]);
    expect(
      await within(screen.getByRole("group", { name: "04:00 PM" })).findByRole("button", {
        name: /Print run review/,
      }),
    ).toBeDefined();
  });

  test("an empty hour of the day opens a new event at that hour", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await chooseView(app, "Day");
    expect(await screen.findByText("Saturday, November 14, 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Add an event at 04:00 PM" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    expect((dialog.getByLabelText("Starts") as HTMLInputElement).value).toBe("2026-11-14T16:00");
    expect((dialog.getByLabelText("Ends") as HTMLInputElement).value).toBe("2026-11-14T17:00");
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Press check");
    await app.user.click(dialog.getByRole("button", { name: "Create event" }));
    expect(await screen.findByText("“Press check” added")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.title === "Press check");
    expect([saved?.start, saved?.end]).toEqual(["2026-11-14T16:00:00.000Z", "2026-11-14T17:00:00.000Z"]);
  });

  test("what the agent made sits in the day's one list, in time order with people's events", async () => {
    const server = newServer();
    for (const [id, title, hour] of [
      ["evt_scout", "Supplier sync", 16],
      ["evt_scout2", "Stock count", 18],
    ] as const)
      server.work.events.push(
        server.work.event("workspace_birchwood", {
          id,
          title,
          start: `2026-11-12T${hour}:00:00.000Z`,
          end: `2026-11-12T${hour}:30:00.000Z`,
          createdBy: { type: "agent", id: "agt_scout" },
          participants: [{ type: "person", id: "usr_ana" }],
        }),
      );
    await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    const thursday = within(await screen.findByRole("region", { name: /^Thursday/ }));
    await thursday.findByRole("button", { name: /Supplier sync/ });
    expect(
      thursday
        .getAllByRole("button")
        .map((button) => button.textContent)
        .filter((text) => text !== ""),
    ).toEqual([
      expect.stringContaining("Print run review"),
      expect.stringContaining("Supplier sync"),
      expect.stringContaining("Stock count"),
    ]);
    expect(thursday.queryByRole("region", { name: "Scout" }) === null).toBe(true);
  });

  test("a run is skipped from its dialog and shows struck through; who can't change the routine can't skip", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Sunday/)).findByRole("button", { name: /Morning digest/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Morning digest" }));
    await app.user.click(dialog.getByRole("button", { name: "Skip this run" }));
    expect(await screen.findByText("Run skipped")).toBeDefined();
    expect(
      await within(day(/^Sunday/)).findByRole("button", { name: /Skipped: Morning digest/ }),
    ).toBeDefined();
    expect(app.server.work.skips.has("rtn_digest|2026-11-15T09:00:00.000Z")).toBe(true);
  });

  test("someone who didn't make the routine sees its run without a skip", async () => {
    const server = newServer();
    const digest = server.work.routines.find((each) => each.id === "rtn_digest");
    if (digest !== undefined) digest.target = { kind: "channel", channelId: "ch_general" };
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_iris", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Sunday/)).findByRole("button", { name: /Morning digest/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Morning digest" }));
    expect(dialog.getByText("Only who made the routine or an admin can skip a run.")).toBeDefined();
    expect(dialog.queryByRole("button", { name: "Skip this run" }) === null).toBe(true);
  });

  test("a drag from a screen that saw a single event doesn't move the series it became", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    const seen = app.server.work.events.find((event) => event.id === "evt_review");
    if (seen !== undefined) seen.rule = { freq: "daily", timezone: "UTC" };
    const dataTransfer = { setData: () => undefined, getData: () => "evt_review", effectAllowed: "" };
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(day(/^Friday/), { dataTransfer });
    fireEvent.drop(day(/^Friday/), { dataTransfer });
    expect(await screen.findByText(/made this event repeat after you opened it/)).toBeDefined();
    expect(app.server.work.events.find((event) => event.id === "evt_review")?.start).toBe(
      "2026-11-12T14:00:00.000Z",
    );
  });

  test("an event dragged to another day keeps its time, and Undo puts it back", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    expect(review.getAttribute("draggable")).toBe("true");
    const dataTransfer = { setData: () => undefined, getData: () => "evt_review", effectAllowed: "" };
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(day(/^Saturday/), { dataTransfer });
    fireEvent.drop(day(/^Saturday/), { dataTransfer });
    expect(await screen.findByText("“Print run review” moved to Saturday, November 14")).toBeDefined();
    const moved = app.server.work.events.find((event) => event.id === "evt_review");
    expect([moved?.start, moved?.end]).toEqual(["2026-11-14T14:00:00.000Z", "2026-11-14T15:00:00.000Z"]);
    expect(await within(day(/^Saturday/)).findByRole("button", { name: /Print run review/ })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("“Print run review” is back where it was")).toBeDefined();
    expect(moved?.start).toBe("2026-11-12T14:00:00.000Z");
    expect(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ })).toBeDefined();
  });

  test("Undo doesn't put back an event someone else moved after", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(day(/^Saturday/), { dataTransfer });
    fireEvent.drop(day(/^Saturday/), { dataTransfer });
    expect(await screen.findByText("“Print run review” moved to Saturday, November 14")).toBeDefined();
    const moved = app.server.work.events.find((event) => event.id === "evt_review");
    if (moved !== undefined) moved.start = "2026-11-15T14:00:00.000Z";
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByText("Someone moved the event after you, so it stays where they put it."),
    ).toBeDefined();
    expect(moved?.start).toBe("2026-11-15T14:00:00.000Z");
  });

  test("a drag from a stale screen doesn't replace a move someone made meanwhile", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    const event = app.server.work.events.find((each) => each.id === "evt_review");
    if (event !== undefined) event.start = "2026-11-12T13:00:00.000Z";
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(day(/^Saturday/), { dataTransfer });
    fireEvent.drop(day(/^Saturday/), { dataTransfer });
    expect(
      await screen.findByText("Someone moved the event after you, so it stays where they put it."),
    ).toBeDefined();
    expect(event?.start).toBe("2026-11-12T13:00:00.000Z");
  });

  test("Undo doesn't put back an event whose end someone else changed after", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(review, { dataTransfer });
    fireEvent.dragOver(day(/^Saturday/), { dataTransfer });
    fireEvent.drop(day(/^Saturday/), { dataTransfer });
    expect(await screen.findByText("“Print run review” moved to Saturday, November 14")).toBeDefined();
    const moved = app.server.work.events.find((event) => event.id === "evt_review");
    if (moved !== undefined) moved.end = "2026-11-14T16:00:00.000Z";
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByText("Someone moved the event after you, so it stays where they put it."),
    ).toBeDefined();
    expect([moved?.start, moved?.end]).toEqual(["2026-11-14T14:00:00.000Z", "2026-11-14T16:00:00.000Z"]);
  });

  test("an event an agent made moves by dragging for someone in it", async () => {
    const server = newServer();
    server.work.events.push(
      server.work.event("workspace_birchwood", {
        id: "evt_agent",
        title: "Supplier sync",
        start: "2026-11-12T16:00:00.000Z",
        end: "2026-11-12T17:00:00.000Z",
        createdBy: { type: "agent", id: "agt_scout" },
        participants: [{ type: "person", id: "usr_ana" }],
      }),
    );
    await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const sync = await within(day(/^Thursday/)).findByRole("button", { name: /Supplier sync/ });
    expect(sync.getAttribute("draggable")).toBe("true");
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(sync, { dataTransfer });
    fireEvent.dragOver(day(/^Friday/), { dataTransfer });
    fireEvent.drop(day(/^Friday/), { dataTransfer });
    expect(await screen.findByText("“Supplier sync” moved to Friday, November 13")).toBeDefined();
  });

  test("a proposal with one time shows that time beside its button", async () => {
    await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    const card = within(await screen.findByRole("article", { name: "Paper supplier call" }));
    expect(card.getByText(/Fri, Nov 13/)).toBeDefined();
    expect(card.getByRole("button", { name: "Add to calendar" })).toBeDefined();
  });

  test("someone who isn't in an event can't drag it", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_iris" });
    await screen.findByRole("region", { name: /^Thursday/ });
    const review = await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ });
    expect(review.getAttribute("draggable") === null).toBe(true);
    fireEvent.dragStart(review, { dataTransfer: { setData: () => undefined, effectAllowed: "" } });
    fireEvent.dragOver(day(/^Saturday/));
    fireEvent.drop(day(/^Saturday/));
    expect(app.server.calls.some((call) => call.method === "updateCalendarEvent")).toBe(false);
  });

  test("an agent's change shows in the event's history with an Undo for its action", async () => {
    const server = newServer();
    server.work.changes.push({
      id: "ech_agent",
      workspaceId: "workspace_birchwood",
      eventId: "evt_review",
      actionId: "act_move",
      actor: { type: "agent", id: "agt_scout" },
      kind: "updated",
      before: {
        title: "Print run review",
        start: "2026-11-11T14:00:00.000Z",
        end: "2026-11-11T15:00:00.000Z",
      },
      after: {
        title: "Print run review",
        start: "2026-11-12T14:00:00.000Z",
        end: "2026-11-12T15:00:00.000Z",
      },
      at: "2026-11-10T08:00:00.000Z",
      undone: false,
    });
    server.force("undoAction", { kind: "error", status: 409, code: "action.expired" });
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    const history = within(await screen.findByRole("list", { name: "History" }));
    expect(history.getByText("Scout changed it")).toBeDefined();
    await app.user.click(history.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(
        server.calls.some((call) => call.method === "undoAction" && call.params.actionId === "act_move"),
      ).toBe(true),
    );
  });

  test("of an agent's two times, the second one is picked and booked", async () => {
    const server = newServer();
    const [sync] = server.work.proposals;
    if (sync !== undefined)
      sync.options = [
        { start: "2026-11-13T15:00:00.000Z", end: "2026-11-13T15:30:00.000Z" },
        { start: "2026-11-14T10:00:00.000Z", end: "2026-11-14T10:30:00.000Z" },
      ];
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    const card = within(await screen.findByRole("article", { name: "Paper supplier call" }));
    expect(card.getByText("2 times")).toBeDefined();
    await app.user.click(card.getByRole("button", { name: "Choose a time" }));
    const picks = card.getAllByRole("button", { name: /^Pick / });
    expect(picks).toHaveLength(2);
    await app.user.click(picks[1] as HTMLElement);
    expect(await screen.findByText("“Paper supplier call” is on the calendar")).toBeDefined();
    expect(sync?.chosen).toBe(1);
    expect(
      await within(day(/^Saturday/)).findByRole("button", { name: /Paper supplier call/ }),
    ).toBeDefined();
  });
});

describe("connecting calendars", () => {
  test("is a sub-view with its own address, and the calendar is one step back", async () => {
    const app = await renderApp({ path: `${CALENDAR}?connect=1`, signedInAs: "usr_ana" });
    const view = within(await screen.findByRole("region", { name: "Connect calendars" }));
    expect(view.getByRole("heading", { name: "Busy time from your other calendars" })).toBeDefined();
    expect(screen.queryByRole("region", { name: /^Thursday/ }) === null).toBe(true);
    await app.user.click(view.getByRole("link", { name: "Calendar" }));
    expect(await screen.findByRole("region", { name: /^Thursday/ })).toBeDefined();
  });

  test("the address shows once when made; another calendar is added; Google hides when the server lacks it", async () => {
    const server = newServer();
    server.work.googleConfigured = false;
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const dialog = await openConnect(app);
    await app.user.click(dialog.getByRole("switch", { name: "See this calendar in another app" }));
    const address = (await dialog.findByRole("textbox", { name: "Calendar address" })) as HTMLInputElement;
    expect(address.value.startsWith("https://vanr.test/api/v1/calendar-feeds/")).toBe(true);
    expect(dialog.getByRole("button", { name: "Replace address" })).toBeDefined();
    // One address per person: the screen says a new one turns the old one off. Outside calendars say teammates'
    // scheduling avoids their busy times.
    expect(dialog.getByText(/making a new one turns off the old one\./)).toBeDefined();
    expect(
      dialog.getByText(/find a time with you, it avoids these times without showing them\./),
    ).toBeDefined();

    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Home");
    await app.user.type(
      dialog.getByRole("textbox", { name: "iCal address" }),
      "https://calendar.example/home.ics",
    );
    await app.user.click(dialog.getByRole("button", { name: "Add calendar" }));
    expect(await screen.findByText("“Home” added")).toBeDefined();
    expect(await dialog.findByText(/^0 busy times, read /)).toBeDefined();
    expect(dialog.getByRole("button", { name: "Remove Home" })).toBeDefined();

    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Router");
    await app.user.type(dialog.getByRole("textbox", { name: "iCal address" }), "https://localhost/admin.ics");
    await app.user.click(dialog.getByRole("button", { name: "Add calendar" }));
    expect(
      await screen.findByText("That address is on a private network, which this server doesn't allow."),
    ).toBeDefined();
    expect(server.work.outside.map((each) => each.name)).toEqual(["Home"]);
    expect(dialog.queryByRole("heading", { name: "Google Calendar" }) === null).toBe(true);
  });

  test("outside calendars default to iCal and can add a CalDAV calendar with credentials", async () => {
    const server = newServer();
    server.work.googleConfigured = false;
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const dialog = await openConnect(app);

    expect(dialog.getByRole("radio", { name: "iCal (.ics)" }).getAttribute("aria-checked")).toBe("true");
    expect(dialog.queryByRole("textbox", { name: "Username" }) === null).toBe(true);
    expect(dialog.queryByLabelText("Password") === null).toBe(true);

    await app.user.click(dialog.getByRole("radio", { name: "CalDAV" }));
    expect(dialog.getByRole("textbox", { name: "CalDAV address" })).toBeDefined();
    const userField = dialog.getByRole("textbox", { name: "Username" }) as HTMLInputElement;
    const passField = dialog.getByLabelText("Password") as HTMLInputElement;
    expect(passField.type).toBe("password");
    expect(passField.getAttribute("autocomplete")).toBe("off");

    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Fastmail");
    await app.user.type(
      dialog.getByRole("textbox", { name: "CalDAV address" }),
      "https://caldav.fastmail.com/dav/calendars/user/ana/",
    );
    await app.user.type(passField, "app-secret-token");
    expect(dialog.getByText("Enter a username to use with this password.")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Add calendar" }).hasAttribute("disabled")).toBe(true);

    await app.user.type(userField, "ana@birchwood.example");
    await app.user.click(dialog.getByRole("button", { name: "Add calendar" }));
    expect(await screen.findByText("“Fastmail” added")).toBeDefined();

    const call = server.calls.find((each) => each.method === "addOutsideCalendar");
    expect(call?.params).toMatchObject({
      workspaceId: "workspace_birchwood",
      kind: "caldav",
      name: "Fastmail",
      url: "https://caldav.fastmail.com/dav/calendars/user/ana/",
      username: "ana@birchwood.example",
      password: "app-secret-token",
    });
    expect(userField.value).toBe("");
    expect(passField.value).toBe("");
    expect(dialog.getByText("caldav.fastmail.com · CalDAV")).toBeDefined();

    await app.user.click(dialog.getByRole("radio", { name: "iCal (.ics)" }));
    expect(dialog.queryByRole("textbox", { name: "Username" }) === null).toBe(true);
    expect(dialog.getByRole("textbox", { name: "iCal address" })).toBeDefined();
  });

  test("CalDAV password clears immediately while in-flight and never lingers in the mutation cache", async () => {
    const secret = "caldav-never-cache-me-9f8e7d";
    const server = newServer();
    server.work.googleConfigured = false;
    const held = server.hold("addOutsideCalendar");
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const dialog = await openConnect(app);

    await app.user.click(dialog.getByRole("radio", { name: "CalDAV" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Nextcloud");
    await app.user.type(
      dialog.getByRole("textbox", { name: "CalDAV address" }),
      "https://cloud.example/remote.php/dav/",
    );
    await app.user.type(dialog.getByRole("textbox", { name: "Username" }), "ana");
    const passField = dialog.getByLabelText("Password") as HTMLInputElement;
    await app.user.type(passField, secret);

    await app.user.click(dialog.getByRole("button", { name: "Add calendar" }));
    // Password input is cleared immediately before the delayed network request settles,
    // and the mutation cache does not retain the plaintext password even while pending.
    expect(passField.value).toBe("");
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);

    held.release();
    expect(await screen.findByText("“Nextcloud” added")).toBeDefined();
    expect(server.calls.find((each) => each.method === "addOutsideCalendar")?.params.password).toBe(secret);
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);

    await app.user.click(dialog.getByRole("radio", { name: "iCal (.ics)" }));
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);

    await app.user.click(dialog.getByRole("link", { name: "Calendar" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Connect calendars" }) === null).toBe(true),
    );
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);
  });

  test("switching kind while a CalDAV request is in-flight cannot unlock pending state or double-submit", async () => {
    const secret = "caldav-inflight-lock-7c6b5a";
    const server = newServer();
    server.work.googleConfigured = false;
    const held = server.hold("addOutsideCalendar");
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const dialog = await openConnect(app);

    await app.user.click(dialog.getByRole("radio", { name: "CalDAV" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Nextcloud");
    await app.user.type(
      dialog.getByRole("textbox", { name: "CalDAV address" }),
      "https://cloud.example/remote.php/dav/",
    );
    await app.user.type(dialog.getByRole("textbox", { name: "Username" }), "ana");
    const passField = dialog.getByLabelText("Password") as HTMLInputElement;
    await app.user.type(passField, secret);

    const addButton = dialog.getByRole("button", { name: "Add calendar" });
    await app.user.click(addButton);
    expect(passField.value).toBe("");

    const icsRadio = dialog.getByRole("radio", { name: "iCal (.ics)" }) as HTMLButtonElement;
    const caldavRadio = dialog.getByRole("radio", { name: "CalDAV" }) as HTMLButtonElement;
    expect(icsRadio.disabled).toBe(true);
    expect(caldavRadio.disabled).toBe(true);
    expect(addButton.getAttribute("aria-busy")).toBe("true");

    // Clicking the iCal radio and trying to re-submit while held must neither switch kind nor fire a second call.
    await app.user.click(icsRadio);
    expect(caldavRadio.getAttribute("aria-checked")).toBe("true");
    expect(dialog.getByRole("textbox", { name: "Username" })).toBeDefined();
    expect(addButton.getAttribute("aria-busy")).toBe("true");
    await app.user.click(addButton);
    expect(server.calls.filter((each) => each.method === "addOutsideCalendar").length).toBe(1);
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);

    held.release();
    expect(await screen.findByText("“Nextcloud” added")).toBeDefined();
    expect(server.calls.filter((each) => each.method === "addOutsideCalendar").length).toBe(1);
    expect(icsRadio.disabled).toBe(false);

    // Once settled, switching to iCal and submitting a new calendar works cleanly without leaking the prior secret.
    await app.user.click(icsRadio);
    expect(dialog.getByRole("textbox", { name: "iCal address" })).toBeDefined();
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Holidays");
    await app.user.type(
      dialog.getByRole("textbox", { name: "iCal address" }),
      "https://holidays.example/br.ics",
    );
    await app.user.click(addButton);
    expect(await screen.findByText("“Holidays” added")).toBeDefined();

    const addCalls = server.calls.filter((each) => each.method === "addOutsideCalendar");
    expect(addCalls.length).toBe(2);
    expect(addCalls[0]?.params.password).toBe(secret);
    expect(addCalls[1]?.params).toMatchObject({
      workspaceId: "workspace_birchwood",
      name: "Holidays",
      url: "https://holidays.example/br.ics",
    });
    expect(addCalls[1]?.params.password).toBeUndefined();
    expect(JSON.stringify(app.runtime.queryClient.getMutationCache().getAll())).not.toContain(secret);
  });

  test("Google, connected, syncs and says it checks every 15 minutes without a public address", async () => {
    const server = newServer();
    server.work.googleBy.set("workspace_birchwood|usr_ana", {
      ...server.work.googleOf({ workspaceId: "workspace_birchwood", user: { id: "usr_ana" } }),
      email: "ana@birchwood.example",
    });
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    const dialog = await openConnect(app);
    expect(await dialog.findByText("Connected as ana@birchwood.example")).toBeDefined();
    // What goes to Google, and that disconnecting takes it off.
    expect(dialog.getByText(/including workspace events other people made/)).toBeDefined();
    expect(dialog.getByText(/Disconnecting asks Google to remove those copies/)).toBeDefined();
    expect(dialog.getByText(/Checks for changes every 15 minutes\./)).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText("Google Calendar synced")).toBeDefined();
  });

  test("a repeating event's form shows the next times it falls on", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "Every week on Monday");
    expect(dialog.getByText(/^Next: /).textContent).toContain("Nov 16");
  });

  test("an event is renamed, set to an exact time, given notes and a place from its dialog", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    const open = within(await screen.findByRole("dialog", { name: "Print run review" }));
    await app.user.click(open.getByRole("button", { name: "Edit event" }));
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    const title = form.getByRole("textbox", { name: "Title" });
    await app.user.clear(title);
    await app.user.type(title, "Proof review");
    for (const [label, value] of [
      ["Starts", "2026-11-12T16:15"],
      ["Ends", "2026-11-12T17:05"],
    ] as const) {
      const input = form.getByLabelText(label);
      await app.user.clear(input);
      await app.user.type(input, value);
    }
    const where = form.getByRole("textbox", { name: "Where" });
    await app.user.clear(where);
    await app.user.type(where, "Bindery");
    await app.user.type(form.getByRole("textbox", { name: "Notes" }), "Bring the proofs");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Proof review” saved")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.id === "evt_review");
    expect(saved?.title).toBe("Proof review");
    expect(saved?.start).toBe("2026-11-12T16:15:00.000Z");
    expect(saved?.end).toBe("2026-11-12T17:05:00.000Z");
    expect(saved?.location).toBe("Bindery");
    expect(saved?.description).toBe("Bring the proofs");
  });

  test("renaming an event whose start has seconds leaves its time alone", async () => {
    const server = newServer();
    const seeded = server.work.events.find((event) => event.id === "evt_review");
    if (seeded !== undefined) seeded.start = "2026-11-12T14:00:45.000Z";
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Print run review" })).getByRole("button", {
        name: "Edit event",
      }),
    );
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    await app.user.type(form.getByRole("textbox", { name: "Title" }), " (final)");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Print run review (final)” saved")).toBeDefined();
    expect(server.work.events.find((event) => event.id === "evt_review")?.start).toBe(
      "2026-11-12T14:00:45.000Z",
    );
  });

  test("a series is made from the person's own words, with the next dates before it is saved", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Stand-up");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "In my own words");
    expect(dialog.getByRole("button", { name: "Create event" }).hasAttribute("disabled")).toBe(true);
    await app.user.type(dialog.getByRole("textbox", { name: "How it repeats" }), "every other Monday");
    await waitFor(() => expect(dialog.getByText(/^Next: /).textContent).toContain("Nov 23"));
    expect(dialog.getByText(/^Next: /).textContent).toContain("Nov 9");
    await app.user.click(dialog.getByRole("button", { name: "Create event" }));
    expect(await screen.findByText("“Stand-up” added")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.title === "Stand-up");
    expect(saved?.rule?.interval).toBe(2);
    expect(saved?.rule?.weekdays).toEqual(["MO"]);
    // On the calendar too: this Monday, not the next, then the one after.
    expect(await within(day(/^Monday/)).findByRole("button", { name: /Stand-up/ })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    await screen.findByRole("region", { name: "Monday, November 16" });
    expect(within(day(/^Monday/)).queryByRole("button", { name: /Stand-up/ }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(
      await within(day(/^Monday, November 23/)).findByRole("button", { name: /Stand-up/ }),
    ).toBeDefined();
  });

  test("a rename sends only the title: a place someone set meanwhile stays", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Print run review" })).getByRole("button", {
        name: "Edit event",
      }),
    );
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    const seen = app.server.work.events.find((event) => event.id === "evt_review");
    if (seen !== undefined) seen.location = "Bindery";
    await app.user.type(form.getByRole("textbox", { name: "Title" }), " (final)");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Print run review (final)” saved")).toBeDefined();
    expect(app.server.work.events.find((event) => event.id === "evt_review")?.location).toBe("Bindery");
  });

  test("a rename leaves a note it never touched, even one that ends in a line break, as someone else changed it", async () => {
    const server = newServer();
    const review = server.work.events.find((event) => event.id === "evt_review");
    if (review !== undefined) review.description = "Bring the proofs\n";
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Print run review" })).getByRole("button", {
        name: "Edit event",
      }),
    );
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    if (review !== undefined) review.description = "Bring the proofs and the samples";
    await app.user.type(form.getByRole("textbox", { name: "Title" }), " (final)");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Print run review (final)” saved")).toBeDefined();
    expect(app.server.work.events.find((event) => event.id === "evt_review")?.description).toBe(
      "Bring the proofs and the samples",
    );
  });

  test("words whose time the first day skips (the clocks jump) say so, and the series can't be sent", async () => {
    process.env.TZ = "America/New_York";
    try {
      const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
      await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
      const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
      await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Night shift");
      // Sunday 2027-03-14 jumps from 02:00 to 03:00 in New York.
      fireEvent.change(dialog.getByLabelText("Starts"), { target: { value: "2027-03-14T10:00" } });
      fireEvent.change(dialog.getByLabelText("Ends"), { target: { value: "2027-03-14T11:00" } });
      await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "In my own words");
      await app.user.type(dialog.getByRole("textbox", { name: "How it repeats" }), "every Sunday at 02:30");
      expect(
        await dialog.findByText(
          "02:30 doesn't exist on this first day (the clocks change). Start the series on another day.",
        ),
      ).toBeDefined();
      expect(dialog.getByRole("button", { name: "Create event" }).hasAttribute("disabled")).toBe(true);
      expect((dialog.getByLabelText("Starts") as HTMLInputElement).value).toBe("2027-03-14T10:00");
    } finally {
      process.env.TZ = "UTC";
    }
  });

  test("a time in the person's words is the series' time: the form moves there, the next dates show it, and it is saved", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Proofing");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "In my own words");
    await app.user.type(dialog.getByRole("textbox", { name: "How it repeats" }), "every Monday at 15:00");
    await waitFor(() =>
      expect((dialog.getByLabelText("Starts") as HTMLInputElement).value).toBe("2026-11-09T15:00"),
    );
    expect((dialog.getByLabelText("Ends") as HTMLInputElement).value).toBe("2026-11-09T16:00");
    expect(dialog.getByText(/^Next: /).textContent).toContain("3:00");
    await app.user.click(dialog.getByRole("button", { name: "Create event" }));
    expect(await screen.findByText("“Proofing” added")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.title === "Proofing");
    expect([saved?.start, saved?.end]).toEqual(["2026-11-09T15:00:00.000Z", "2026-11-09T16:00:00.000Z"]);
  });

  test("a rename from a screen that saw a single event sends the title only, and stops if it became a series", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^Thursday/ });
    await app.user.click(await within(day(/^Thursday/)).findByRole("button", { name: /Print run review/ }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Print run review" })).getByRole("button", {
        name: "Edit event",
      }),
    );
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    // Meanwhile someone makes it repeat every day.
    const seen = app.server.work.events.find((event) => event.id === "evt_review");
    if (seen !== undefined) seen.rule = { freq: "daily", timezone: "UTC" };
    await app.user.type(form.getByRole("textbox", { name: "Title" }), " (final)");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await form.findByText(/made this event repeat after you opened it/)).toBeDefined();
    const still = app.server.work.events.find((event) => event.id === "evt_review");
    expect([still?.title, still?.rule]).toEqual(["Print run review", { freq: "daily", timezone: "UTC" }]);
  });

  test("words with two times of day say an event repeats at one, and can't be sent", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Twice");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "In my own words");
    await app.user.type(
      dialog.getByRole("textbox", { name: "How it repeats" }),
      "every Monday at 9:00 and 15:00",
    );
    expect(
      await dialog.findByText("An event repeats at one time of day. Make one event for each time."),
    ).toBeDefined();
    expect(dialog.getByRole("button", { name: "Create event" }).hasAttribute("disabled")).toBe(true);
  });

  test("words that aren't a repetition say so and can't be sent", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Someday");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "In my own words");
    await app.user.type(dialog.getByRole("textbox", { name: "How it repeats" }), "whenever it feels right");
    expect(await dialog.findByText("That wasn't understood. Try “every other Monday”.")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Create event" }).hasAttribute("disabled")).toBe(true);
  });

  test("a series edited from one occurrence asks which part, and only the whole one repeats anew", async () => {
    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: /^Add an event on Monday/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New event" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Title" }), "Desk check");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Repeats" }), "Every day");
    await app.user.click(dialog.getByRole("button", { name: "Create event" }));
    expect(await screen.findByText("“Desk check” added")).toBeDefined();

    await app.user.click(await within(day(/^Tuesday/)).findByRole("button", { name: /Desk check/ }));
    const open = within(await screen.findByRole("dialog", { name: "Desk check" }));
    await app.user.click(open.getByRole("button", { name: "Edit event" }));
    const form = within(await screen.findByRole("dialog", { name: "Edit event" }));
    expect(form.queryByRole("combobox", { name: "Repeats" }) === null).toBe(true);
    // Only this one: Tuesday's takes the new title, Monday's keeps its own.
    const title = form.getByRole("textbox", { name: "Title" });
    await app.user.clear(title);
    await app.user.type(title, "Desk check (moved)");
    await app.user.click(form.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Desk check (moved)” saved")).toBeDefined();
    expect(
      await within(day(/^Tuesday/)).findByRole("button", { name: /Desk check \(moved\)/ }),
    ).toBeDefined();
    expect(within(day(/^Monday/)).getByRole("button", { name: /Desk check/ }).textContent).not.toContain(
      "moved",
    );
    // And Tuesday holds only the one that left the series.
    expect(within(day(/^Tuesday/)).getAllByRole("button", { name: /Desk check/ })).toHaveLength(1);

    await app.user.click(await within(day(/^Wednesday/)).findByRole("button", { name: /Desk check/ }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Desk check" })).getByRole("button", {
        name: "Edit event",
      }),
    );
    const whole = within(await screen.findByRole("dialog", { name: "Edit event" }));
    await app.user.click(whole.getByRole("radio", { name: "Every occurrence" }));
    await chooseOption(app, whole.getByRole("combobox", { name: "Repeats" }), "Every weekday");
    await app.user.click(whole.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("“Desk check” saved")).toBeDefined();
    const saved = app.server.work.events.find((event) => event.title === "Desk check");
    expect(saved?.rule?.weekdays).toEqual(["MO", "TU", "WE", "TH", "FR"]);
    // The time wasn't touched: the series stays where it started.
    expect(saved?.start).toBe("2026-11-09T10:00:00.000Z");
  });
});

describe("the test server, as the server", () => {
  const api = () => {
    const server = newServer();
    const fetch = server.fetch({ session: server.sessionFor("usr_ana") });
    const base = "/api/v1/workspaces/workspace_birchwood/calendar";
    const send = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: res.status === 204 ? null : await res.json() };
    };
    return { server, send };
  };

  test("only one occurrence leaves its series, once, and only when the change is valid", async () => {
    const { server, send } = api();
    const made = await send("POST", "/events", {
      title: "Daily",
      start: "2026-11-09T09:00:00.000Z",
      end: "2026-11-09T10:00:00.000Z",
      timezone: "UTC",
      rule: { freq: "daily", timezone: "UTC" },
    });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const tuesday = "2026-11-10T09:00:00.000Z";
    const count = () => server.work.events.filter((event) => event.title === "Daily").length;
    const bad = await send("PATCH", `/events/${id}`, {
      scope: "this",
      instanceStart: tuesday,
      end: "2026-11-10T08:00:00.000Z",
    });
    expect(bad.status).toBe(400);
    expect([count(), server.work.events.find((event) => event.id === id)?.exdates]).toEqual([1, []]);
    const good = { scope: "this", instanceStart: tuesday, title: "Tuesday only" };
    expect((await send("PATCH", `/events/${id}`, good)).status).toBe(200);
    expect(count()).toBe(1);
    expect((await send("PATCH", `/events/${id}`, good)).status).toBe(404);
    expect(server.work.events.filter((event) => event.title === "Tuesday only")).toHaveLength(1);
  });

  test("a change that expects a single event is refused once it became a series, and untouched fields stay", async () => {
    const { server, send } = api();
    const made = await send("POST", "/events", {
      title: "Weekly",
      start: "2026-11-09T09:00:00.000Z",
      end: "2026-11-09T10:00:00.000Z",
      timezone: "UTC",
      location: "Bindery",
    });
    const id = made.json.id as string;
    expect((await send("PATCH", `/events/${id}`, { title: "Weekly sync", ifSingle: true })).status).toBe(200);
    expect(server.work.events.find((event) => event.id === id)?.location).toBe("Bindery");
    await send("PATCH", `/events/${id}`, { rule: { freq: "weekly", weekdays: ["MO"], timezone: "UTC" } });
    const stale = await send("PATCH", `/events/${id}`, {
      start: "2026-11-10T16:00:00.000Z",
      end: "2026-11-10T17:00:00.000Z",
      ifStart: "2026-11-09T09:00:00.000Z",
      ifEnd: "2026-11-09T10:00:00.000Z",
      ifSingle: true,
    });
    expect([stale.status, stale.json.error?.code]).toEqual([409, "calendar.became_series"]);
    expect(server.work.events.find((event) => event.id === id)?.start).toBe("2026-11-09T09:00:00.000Z");
  });

  test("a series whose first occurrence is weeks away answers with it", async () => {
    const { send } = api();
    const made = await send("POST", "/events", {
      title: "Monthly",
      start: "2026-11-10T09:00:00.000Z",
      end: "2026-11-10T10:00:00.000Z",
      timezone: "UTC",
    });
    const changed = await send("PATCH", `/events/${made.json.id}`, {
      rule: { freq: "monthly", byMonthDay: [1], timezone: "UTC" },
    });
    expect([changed.status, changed.json.start]).toEqual([200, "2026-12-01T09:00:00.000Z"]);
  });

  test("each day of a whole-day series is its local day across a clock change", async () => {
    const { send } = api();
    const made = await send("POST", "/events", {
      title: "Spring",
      start: "2026-03-07T05:00:00.000Z",
      end: "2026-03-08T05:00:00.000Z",
      allDay: true,
      timezone: "America/New_York",
      rule: { freq: "daily", timezone: "America/New_York" },
    });
    expect(made.status).toBe(201);
    const range = await send(
      "GET",
      `?from=${encodeURIComponent("2026-03-07T00:00:00.000Z")}&to=${encodeURIComponent("2026-03-12T00:00:00.000Z")}`,
    );
    const days = (range.json.events as { title: string; startDate: string; endDate: string }[])
      .filter((event) => event.title === "Spring")
      .map((event) => [event.startDate, event.endDate]);
    expect(days.slice(0, 3)).toEqual([
      ["2026-03-07", "2026-03-07"],
      ["2026-03-08", "2026-03-08"],
      ["2026-03-09", "2026-03-09"],
    ]);
  });
});

describe("multi-day due item spans", () => {
  test("a task with startDate..dueDate renders across each visible day of the week and clips at window edges", async () => {
    const server = newServer();
    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    if (first === undefined || second === undefined) throw new Error("Expected seeded issues");
    // Inside the week Nov 9..Nov 15: Tue Nov 10 -> Thu Nov 12.
    first.startDate = "2026-11-10";
    first.dueDate = "2026-11-12";
    // Clipped on the left edge: Fri Nov 6 -> Tue Nov 10.
    second.startDate = "2026-11-06";
    second.dueDate = "2026-11-10";

    const app = await renderApp({ path: CALENDAR, signedInAs: "usr_ana", server });
    await screen.findByRole("region", { name: /^Thursday/ });

    // Clipped left span shows Ongoing on Monday and Due on Tuesday (keeping its agent attribution).
    expect(
      within(day(/^Monday/)).getByRole("link", {
        name: "Ongoing: #2 Draft the release notes, with Scout",
      }),
    ).toBeDefined();
    expect(
      within(day(/^Tuesday/)).getByRole("link", {
        name: "Due: #2 Draft the release notes, with Scout",
      }),
    ).toBeDefined();
    expect(within(day(/^Wednesday/)).queryByRole("link", { name: /#2 Draft the release notes/ })).toBeNull();

    // Multi-day span shows Starts on Tuesday, Ongoing on Wednesday, Due on Thursday.
    expect(
      within(day(/^Tuesday/)).getByRole("link", { name: "Starts: #1 Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(
      within(day(/^Wednesday/)).getByRole("link", { name: "Ongoing: #1 Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(
      within(day(/^Thursday/)).getByRole("link", { name: "Due: #1 Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(
      within(day(/^Friday/)).queryByRole("link", { name: /#1 Reprint the spring catalogue/ }),
    ).toBeNull();

    // Switching to Month view keeps the span distributed across the visible month cells.
    await chooseView(app, "Month");
    expect(
      await within(screen.getByRole("region", { name: "Tuesday, November 10" })).findByRole("link", {
        name: "Starts: #1 Reprint the spring catalogue",
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("region", { name: "Wednesday, November 11" })).getByRole("link", {
        name: "Ongoing: #1 Reprint the spring catalogue",
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("region", { name: "Thursday, November 12" })).getByRole("link", {
        name: "Due: #1 Reprint the spring catalogue",
      }),
    ).toBeDefined();
  });
});
