import { describe, expect, test } from "bun:test";

// Fixtures run in UTC so local calendar days match the ISO dates deterministically.
process.env.TZ = "UTC";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

function seedCatalogueTasks(server: ReturnType<typeof newServer>) {
  const first = server.work.issues.find((issue) => issue.number === 1);
  const second = server.work.issues.find((issue) => issue.number === 2);
  const third = server.work.issues.find((issue) => issue.number === 3);
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("Expected seeded issues #1, #2 and #3");
  }
  first.projectId = "prj_catalogue";
  first.columnId = "col_prj_catalogue_todo";
  first.startDate = "2026-11-10";
  first.dueDate = "2026-11-12";

  second.projectId = "prj_catalogue";
  second.columnId = "col_prj_catalogue_in_progress";
  second.startDate = null;
  second.dueDate = "2026-11-14";

  third.projectId = "prj_catalogue";
  third.columnId = "col_prj_catalogue_done";
  third.status = "done";
  third.startDate = "2026-11-16";
  third.dueDate = null;

  return { first, second, third };
}

describe("ProjectCalendarView", () => {
  test("switches between List and Calendar in 1 click, renders month/week grids and navigates Previous/Today/Next", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    // Switch to Calendar tab from List view.
    await app.user.click(screen.getByRole("tab", { name: "Calendar" }));
    expect(await screen.findByRole("region", { name: "Project calendar" })).toBeDefined();
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=calendar`);

    // Monthly grid: 42 day cells, current month label, Today highlighted with aria-current="date".
    expect(screen.getByText("November 2026")).toBeDefined();
    expect(screen.getAllByRole("region", { name: /, (October|November|December) \d+$/ })).toHaveLength(42);
    const todayCell = screen.getByRole("region", { name: "Saturday, November 14" });
    expect(todayCell.getAttribute("aria-current")).toBe("date");

    // Month navigation: Next -> December, Previous -> November, Previous -> October, Today -> November.
    await app.user.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.getByText("December 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByText("November 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByText("October 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Today" }));
    expect(screen.getByText("November 2026")).toBeDefined();

    // Switch to Weekly mode: 7 day columns and week range header, navigate Next/Today.
    await app.user.click(screen.getByRole("button", { name: "Week" }));
    expect(screen.getByText("Nov 9 – Nov 15, 2026")).toBeDefined();
    expect(screen.getAllByRole("region", { name: /, November \d+$/ })).toHaveLength(7);
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(screen.getByText("Nov 16 – Nov 22, 2026")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Today" }));
    expect(screen.getByText("Nov 9 – Nov 15, 2026")).toBeDefined();
  });

  test("distributes startDate..dueDate spans, due-only and start-only tasks, opens TaskPeek, and shows undated tray", async () => {
    const server = newServer();
    const { third } = seedCatalogueTasks(server);
    // Add an undated task in the same project.
    const undatedIssue = {
      ...third,
      id: "iss_undated",
      number: 99,
      title: "Unplanned brochure",
      columnId: "col_prj_catalogue_todo",
      status: "todo" as const,
      startDate: null,
      dueDate: null,
    };
    server.work.issues.push(undatedIssue);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Task #1 spans Nov 10 (Start), Nov 11 (Cont.), Nov 12 (Due).
    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    const wed = within(screen.getByRole("region", { name: "Wednesday, November 11" }));
    const thu = within(screen.getByRole("region", { name: "Thursday, November 12" }));
    expect(tue.getByRole("button", { name: /#1 Reprint the spring catalogue/ }).textContent).toContain(
      "Start",
    );
    expect(wed.getByRole("button", { name: /#1 Reprint the spring catalogue/ }).textContent).toContain(
      "Cont.",
    );
    expect(thu.getByRole("button", { name: /#1 Reprint the spring catalogue/ }).textContent).toContain("Due");

    // Task #2 (dueDate only) shows on Nov 14; Task #3 (startDate only) shows on Nov 16 with Start badge.
    const sat = within(screen.getByRole("region", { name: "Saturday, November 14" }));
    expect(sat.getByRole("button", { name: /#2 Draft the release notes/ })).toBeDefined();
    const mon16 = within(screen.getByRole("region", { name: "Monday, November 16" }));
    expect(mon16.getByRole("button", { name: /#3 Archive the old invoices/ }).textContent).toContain("Start");

    // Clicking a task opens TaskPeek.
    await app.user.click(tue.getByRole("button", { name: /#1 Reprint the spring catalogue/ }));
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=calendar&task=1`);

    // Undated tasks tray toggle shows the undated task and opens it in TaskPeek on click.
    await app.user.click(screen.getByRole("button", { name: "1 unscheduled" }));
    const tray = within(screen.getByRole("region", { name: "Unscheduled tasks" }));
    await app.user.click(tray.getByRole("button", { name: /#99 Unplanned brochure/ }));
    await waitFor(() => expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=calendar&task=99`));
  });

  test("clicking a day creates a dated task inline via createIssue without reload", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Click the add button on Friday, November 13.
    await app.user.click(screen.getByRole("button", { name: "Add task on Friday, November 13" }));
    const input = await screen.findByRole("textbox", { name: "New task due Friday, November 13" });
    await app.user.type(input, "Send proof to press{Enter}");

    const fri = within(screen.getByRole("region", { name: "Friday, November 13" }));
    expect(await fri.findByRole("button", { name: /Send proof to press/ })).toBeDefined();

    const created = server.work.issues.find((issue) => issue.title === "Send proof to press");
    expect(created).toBeDefined();
    expect(created?.projectId).toBe("prj_catalogue");
    expect(created?.columnId).toBe("col_prj_catalogue_todo");
    expect(created?.dueDate).toBe("2026-11-13");
  });

  test("reschedules tasks via popover, blocks invalid startDate > dueDate, and preserves duration on shift", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Open reschedule popover for task #1 (currently 2026-11-10..2026-11-12).
    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    await app.user.click(tue.getByRole("button", { name: "Reschedule #1" }));
    const popover = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));

    const startInput = popover.getByLabelText("Start date of #1") as HTMLInputElement;
    const dueInput = popover.getByLabelText("Due date of #1") as HTMLInputElement;
    expect(startInput.value).toBe("2026-11-10");
    expect(dueInput.value).toBe("2026-11-12");

    // Attempt invalid range: startDate > dueDate -> alert shown, Save disabled, no PATCH sent.
    const updatesBefore = server.calls.filter((call) => call.method === "updateIssue").length;
    fireEvent.change(startInput, { target: { value: "2026-11-15" } });
    expect(popover.getByRole("alert").textContent).toBe("Start date must be on or before the due date.");
    expect((popover.getByRole("button", { name: "Save dates" }) as HTMLButtonElement).disabled).toBe(true);
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(updatesBefore);

    // Fix to a valid range 2026-11-11..2026-11-13 and save.
    fireEvent.change(startInput, { target: { value: "2026-11-11" } });
    fireEvent.change(dueInput, { target: { value: "2026-11-13" } });
    await app.user.click(popover.getByRole("button", { name: "Save dates" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBe("2026-11-11");
      expect(updated?.dueDate).toBe("2026-11-13");
    });

    // Shift +1d preserves the 2-day duration (2026-11-11..13 -> 2026-11-12..14).
    const wed = within(screen.getByRole("region", { name: "Wednesday, November 11" }));
    await app.user.click(wed.getByRole("button", { name: "Reschedule #1" }));
    const popover2 = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));
    await app.user.click(popover2.getByRole("button", { name: "Move #1 one day later" }));

    await waitFor(() => {
      const shifted = server.work.issues.find((issue) => issue.number === 1);
      expect(shifted?.startDate).toBe("2026-11-12");
      expect(shifted?.dueDate).toBe("2026-11-14");
    });
    expect(
      within(screen.getByRole("region", { name: "Saturday, November 14" })).getByRole("button", {
        name: /#1 Reprint the spring catalogue/,
      }),
    ).toBeDefined();
  });

  test("locks creation and rescheduling fail-closed for a private project viewer", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.startDate = "2026-11-10";
    first.dueDate = "2026-11-12";

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=calendar`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Viewer can read the task span, but sees no add or reschedule buttons.
    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    expect(tue.getByRole("button", { name: /#1 Reprint the spring catalogue/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Add task on / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reschedule #/ })).toBeNull();

    // Clicking empty space in a day cell does not open quick-create.
    await app.user.click(screen.getByRole("region", { name: "Friday, November 13" }));
    expect(screen.queryByRole("textbox", { name: /^New task due / })).toBeNull();
  });

  test("shows PartError with Retry and locks writes fail-closed on listIssues 503 error", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    server.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });

    expect(await screen.findByText("The project's tasks could not be loaded")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Add task on / })).toBeNull();

    // Retry clears the 503 and renders the interactive calendar.
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Project calendar" })).toBeDefined();
    expect(
      within(screen.getByRole("region", { name: "Tuesday, November 10" })).getByRole("button", {
        name: /#1 Reprint the spring catalogue/,
      }),
    ).toBeDefined();

    // A subsequent 503 while tasks are already loaded shows PartError above the grid and locks writes.
    server.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });
    expect(await screen.findByText("The project's tasks could not be loaded")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Add task on / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reschedule #/ })).toBeNull();
  });

  test("invalidates session and project permissions when a calendar mutation returns 403", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    const meBefore = server.calls.filter((call) => call.method === "getMe").length;
    const projectBefore = server.calls.filter((call) => call.method === "getProject").length;
    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 1);

    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    await app.user.click(tue.getByRole("button", { name: "Reschedule #1" }));
    const popover = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));
    await app.user.click(popover.getByRole("button", { name: "Move #1 one day later" }));

    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "getMe").length).toBeGreaterThan(meBefore);
      expect(server.calls.filter((call) => call.method === "getProject").length).toBeGreaterThan(
        projectBefore,
      );
    });
  });

  test("does not dispatch a second PATCH while pending or when listIssues hits 503 mid-flight", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    const heldPatch = server.hold("updateIssue");
    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    const taskBtn = tue.getByRole("button", { name: /#1 Reprint the spring catalogue/ });
    const wedCell = screen.getByRole("region", { name: "Wednesday, November 11" });
    const thuCell = screen.getByRole("region", { name: "Thursday, November 12" });
    const dataTransfer = { setData: () => undefined, getData: () => "iss_1", effectAllowed: "" };

    // First drag-to-day dispatches PATCH #1 and holds it in flight.
    fireEvent.dragStart(taskBtn, { dataTransfer });
    fireEvent.dragOver(wedCell, { dataTransfer });
    fireEvent.drop(wedCell, { dataTransfer });

    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    });

    // While PATCH #1 is held, force listIssues to 503 and attempt another drag-to-day.
    server.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });
    expect(await screen.findByText("The project's tasks could not be loaded")).toBeDefined();

    fireEvent.dragStart(taskBtn, { dataTransfer });
    fireEvent.dragOver(thuCell, { dataTransfer });
    fireEvent.drop(thuCell, { dataTransfer });

    heldPatch.release();
    await act(async () => {
      await Promise.resolve();
    });

    // Even after PATCH #1 settles, sync error lock keeps further reschedules blocked.
    fireEvent.dragStart(taskBtn, { dataTransfer });
    fireEvent.dragOver(thuCell, { dataTransfer });
    fireEvent.drop(thuCell, { dataTransfer });

    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
  });

  test("does not dispatch a second PATCH when first PATCH returns 403 while getProject is revalidating", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    const heldPatch = server.hold("updateIssue");
    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 1);
    const heldProject = server.hold("getProject");

    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    await app.user.click(tue.getByRole("button", { name: "Reschedule #1" }));
    const popover = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));

    // Trigger PATCH #1 (+1d) and wait for it to be held in flight.
    await app.user.click(popover.getByRole("button", { name: "Move #1 one day later" }));
    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    });

    // While PATCH #1 is in flight, shift buttons are disabled and cannot queue another PATCH.
    expect(
      (popover.getByRole("button", { name: "Move #1 one day earlier" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Release 403 while getProject revalidation stays held -> auth lock blocks any second PATCH.
    const listCallsBefore403 = server.calls.filter((call) => call.method === "listIssues").length;
    heldPatch.release();
    await waitFor(() => {
      expect(
        (popover.getByRole("button", { name: "Move #1 one day later" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    const taskBtn = tue.getByRole("button", { name: /#1 Reprint the spring catalogue/ });
    const wedCell = screen.getByRole("region", { name: "Wednesday, November 11" });
    const dataTransfer = { setData: () => undefined, getData: () => "iss_1", effectAllowed: "" };
    fireEvent.dragStart(taskBtn, { dataTransfer });
    fireEvent.dragOver(wedCell, { dataTransfer });
    fireEvent.drop(wedCell, { dataTransfer });

    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);

    // Wait for listIssues revalidation to finish BEFORE releasing getProject -> once getProject resolves,
    // editing MUST unlock immediately without needing another listIssues fetch.
    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "listIssues").length).toBeGreaterThan(
        listCallsBefore403,
      );
    });
    const listCallsAfterRevalidate = server.calls.filter((call) => call.method === "listIssues").length;
    heldProject.release();
    await waitFor(() => {
      expect(
        (popover.getByRole("button", { name: "Move #1 one day later" }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    expect(server.calls.filter((call) => call.method === "listIssues")).toHaveLength(
      listCallsAfterRevalidate,
    );
  });

  test("preserves remote changes to untouched date fields when saving from reschedule popover", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Open popover while task #1 is 2026-11-10..2026-11-12.
    const tue = within(screen.getByRole("region", { name: "Tuesday, November 10" }));
    await app.user.click(tue.getByRole("button", { name: "Reschedule #1" }));
    const popover = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));
    expect((popover.getByLabelText("Start date of #1") as HTMLInputElement).value).toBe("2026-11-10");
    expect((popover.getByLabelText("Due date of #1") as HTMLInputElement).value).toBe("2026-11-12");

    // Remotely move startDate to 2026-11-09 and refresh listIssues while popover stays open.
    first.startDate = "2026-11-09";
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });
    await waitFor(() => {
      expect((popover.getByLabelText("Start date of #1") as HTMLInputElement).value).toBe("2026-11-09");
    });

    // Edit only dueDate to 2026-11-13 and save -> untouched startDate (09/11) must be preserved.
    fireEvent.change(popover.getByLabelText("Due date of #1"), { target: { value: "2026-11-13" } });
    await app.user.click(popover.getByRole("button", { name: "Save dates" }));

    await waitFor(() => {
      expect(first.startDate).toBe("2026-11-09");
      expect(first.dueDate).toBe("2026-11-13");
    });
    const patchCall = server.calls.filter((call) => call.method === "updateIssue").at(-1);
    expect(patchCall?.params.dueDate).toBe("2026-11-13");
    expect("startDate" in (patchCall?.params ?? {})).toBe(false);
  });

  test("blocks shift shortcuts and drag-to-day for legacy tasks with inverted startDate > dueDate", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    first.startDate = "2026-11-14";
    first.dueDate = "2026-11-12";

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=calendar`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project calendar" });

    // Legacy inverted task renders on dueDate (Thu Nov 12) without draggable enabled.
    const thu = within(screen.getByRole("region", { name: "Thursday, November 12" }));
    const taskBtn = thu.getByRole("button", { name: /#1 Reprint the spring catalogue/ });
    expect(taskBtn.getAttribute("draggable")).toBeNull();

    // Attempting drag-to-day sends zero PATCHes.
    const friCell = screen.getByRole("region", { name: "Friday, November 13" });
    const dataTransfer = { setData: () => undefined, getData: () => first.id, effectAllowed: "" };
    fireEvent.dragStart(taskBtn, { dataTransfer });
    fireEvent.dragOver(friCell, { dataTransfer });
    fireEvent.drop(friCell, { dataTransfer });
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);

    // Popover disables shift buttons (-1d, +1d, +1w) and shows range validation alert; clicking +1d sends 0 PATCHes.
    await app.user.click(thu.getByRole("button", { name: "Reschedule #1" }));
    const popover = within(await screen.findByRole("dialog", { name: "Reschedule task #1" }));
    const prevBtn = popover.getByRole("button", { name: "Move #1 one day earlier" }) as HTMLButtonElement;
    const nextBtn = popover.getByRole("button", { name: "Move #1 one day later" }) as HTMLButtonElement;
    const weekBtn = popover.getByRole("button", { name: "Move #1 one week later" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(weekBtn.disabled).toBe(true);
    expect(popover.getByRole("alert").textContent).toBe("Start date must be on or before the due date.");

    fireEvent.click(nextBtn);
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
  });
});
