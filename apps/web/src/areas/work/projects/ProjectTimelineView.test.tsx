import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { computeTimelinePlacement } from "./ProjectTimelineView.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

function seedTimelineCatalogue(server: FakeServer) {
  const first = server.work.issues.find((issue) => issue.number === 1);
  const second = server.work.issues.find((issue) => issue.number === 2);
  const third = server.work.issues.find((issue) => issue.number === 3);
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("Expected seeded issues #1, #2, #3");
  }

  // Assign custom tone to the To do status so we can verify custom status color tokens.
  const todoStatus = server.work.projectStatuses.find((status) => status.id === "col_prj_catalogue_todo");
  if (todoStatus !== undefined) todoStatus.color = "amber";

  // #1: spans across the left edge of the Nov 9..Nov 15 week, open & overdue relative to 2026-11-14.
  first.projectId = "prj_catalogue";
  first.columnId = "col_prj_catalogue_todo";
  first.status = "todo";
  first.priority = "high";
  first.assignee = { type: "person", id: "usr_jonas" };
  first.startDate = "2026-11-07";
  first.dueDate = "2026-11-11";
  first.labels = ["print"];

  // #2: dueDate-only task on Today (2026-11-14), in_progress (cobalt).
  second.projectId = "prj_catalogue";
  second.columnId = "col_prj_catalogue_in_progress";
  second.status = "in_progress";
  second.priority = "medium";
  second.assignee = { type: "person", id: "usr_ana" };
  second.startDate = null;
  second.dueDate = "2026-11-14";
  second.labels = ["release"];

  // #3: startDate-only task on 2026-11-13, done (moss).
  third.projectId = "prj_catalogue";
  third.columnId = "col_prj_catalogue_done";
  third.status = "done";
  third.priority = "low";
  third.assignee = null;
  third.startDate = "2026-11-13";
  third.dueDate = null;
  third.labels = [];

  // #4: crosses right edge of the Nov 9..Nov 15 week.
  const rightClipped = {
    ...first,
    id: "iss_right_clip",
    number: 4,
    title: "Press calibration run",
    columnId: "col_prj_catalogue_in_progress",
    status: "in_progress" as const,
    priority: "urgent" as const,
    startDate: "2026-11-13",
    dueDate: "2026-11-18",
    labels: [],
    boardPosition: 4096,
  };

  // #5: completely after the current week (Nov 25..Nov 27).
  const futureTask = {
    ...first,
    id: "iss_future",
    number: 5,
    title: "Ship distributor cartons",
    columnId: "col_prj_catalogue_todo",
    status: "todo" as const,
    priority: "none" as const,
    startDate: "2026-11-25",
    dueDate: "2026-11-27",
    labels: [],
    boardPosition: 5120,
  };

  // #6: unscheduled task (neither startDate nor dueDate).
  const unscheduled = {
    ...first,
    id: "iss_unscheduled",
    number: 6,
    title: "Audit paper stock",
    columnId: "col_prj_catalogue_todo",
    status: "todo" as const,
    priority: "medium" as const,
    startDate: null,
    dueDate: null,
    labels: ["inventory"],
    boardPosition: 6144,
  };

  server.work.issues.push(rightClipped, futureTask, unscheduled);
  return { first, second, third, rightClipped, futureTask, unscheduled };
}

describe("computeTimelinePlacement", () => {
  test("computes ranges, single-date bars, window clipping, and out-of-range states", () => {
    // Window: 2026-11-09 .. 2026-11-15 (7 days)
    expect(computeTimelinePlacement(null, null, "2026-11-09", 7)).toBeNull();

    const inside = computeTimelinePlacement("2026-11-10", "2026-11-12", "2026-11-09", 7);
    expect(inside).toMatchObject({
      inWindow: true,
      kind: "range",
      clampedStart: 1,
      clampedEnd: 3,
      clippedLeft: false,
      clippedRight: false,
    });
    if (inside?.inWindow) {
      expect(inside.leftPct).toBeCloseTo((1 / 7) * 100, 5);
      expect(inside.widthPct).toBeCloseTo((3 / 7) * 100, 5);
    }

    const dueOnly = computeTimelinePlacement(null, "2026-11-14", "2026-11-09", 7);
    expect(dueOnly).toMatchObject({
      inWindow: true,
      kind: "dueOnly",
      clampedStart: 5,
      clampedEnd: 5,
      clippedLeft: false,
      clippedRight: false,
    });

    const startOnly = computeTimelinePlacement("2026-11-13", null, "2026-11-09", 7);
    expect(startOnly).toMatchObject({
      inWindow: true,
      kind: "startOnly",
      clampedStart: 4,
      clampedEnd: 4,
      clippedLeft: false,
      clippedRight: false,
    });

    const spansBothEdges = computeTimelinePlacement("2026-11-05", "2026-11-20", "2026-11-09", 7);
    expect(spansBothEdges).toMatchObject({
      inWindow: true,
      kind: "range",
      clampedStart: 0,
      clampedEnd: 6,
      clippedLeft: true,
      clippedRight: true,
      leftPct: 0,
      widthPct: 100,
    });

    expect(computeTimelinePlacement("2026-11-01", "2026-11-08", "2026-11-09", 7)).toMatchObject({
      inWindow: false,
      overflow: "before",
    });

    expect(computeTimelinePlacement("2026-11-16", "2026-11-19", "2026-11-09", 7)).toMatchObject({
      inWindow: false,
      overflow: "after",
    });
  });
});

describe("ProjectTimelineView", () => {
  test("switches Week/Month zoom, navigates Previous/Today/Next, and shows the Today marker only when in range", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    // Switch from List to Timeline in 1 click via the view switcher tab.
    await app.user.click(screen.getByRole("tab", { name: "Timeline" }));
    const board = await screen.findByRole("region", { name: "Project timeline" });
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=timeline`);

    // Default Week zoom: Mon 2026-11-09 .. Sun 2026-11-15 with Today marker on 2026-11-14.
    expect(board.getAttribute("data-window-start")).toBe("2026-11-09");
    expect(board.getAttribute("data-window-end")).toBe("2026-11-15");
    expect(within(board).getByRole("img", { name: "Today" }).getAttribute("data-date")).toBe("2026-11-14");

    // Next week hides Today marker.
    await app.user.click(screen.getByRole("button", { name: "Next week" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-11-16");
    expect(board.getAttribute("data-window-end")).toBe("2026-11-22");
    expect(within(board).queryByRole("img", { name: "Today" })).toBeNull();

    // Previous week returns to Today's week and restores the Today marker.
    await app.user.click(screen.getByRole("button", { name: "Previous week" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-11-09");
    expect(within(board).getByRole("img", { name: "Today" })).toBeDefined();

    // Move back one week and return via Today button.
    await app.user.click(screen.getByRole("button", { name: "Previous week" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-11-02");
    expect(within(board).queryByRole("img", { name: "Today" })).toBeNull();

    await app.user.click(screen.getByRole("button", { name: "Today" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-11-09");
    expect(within(board).getByRole("img", { name: "Today" })).toBeDefined();

    // Switch to Month zoom: Nov 1 .. Nov 30, 2026.
    const monthBtn = screen.getByRole("button", { name: "Month" });
    await app.user.click(monthBtn);
    expect(monthBtn.getAttribute("aria-pressed")).toBe("true");
    expect(board.getAttribute("data-window-start")).toBe("2026-11-01");
    expect(board.getAttribute("data-window-end")).toBe("2026-11-30");
    expect(within(board).getByRole("img", { name: "Today" })).toBeDefined();

    // Next month moves to Dec 2026 without Today marker; Today restores Nov 2026.
    await app.user.click(screen.getByRole("button", { name: "Next month" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-12-01");
    expect(board.getAttribute("data-window-end")).toBe("2026-12-31");
    expect(within(board).queryByRole("img", { name: "Today" })).toBeNull();

    await app.user.click(screen.getByRole("button", { name: "Today" }));
    expect(board.getAttribute("data-window-start")).toBe("2026-11-01");
    expect(within(board).getByRole("img", { name: "Today" })).toBeDefined();
  });

  test("renders positioned and clipped bars (range, dueOnly, startOnly, overdue, status tone), jump-to-range, and opens TaskPeek", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    const board = await screen.findByRole("region", { name: "Project timeline" });

    // #1: left-clipped overdue range with custom amber status tone.
    const bar1 = within(board).getByRole("button", { name: /#1 Reprint the spring catalogue.*overdue/i });
    expect(bar1.getAttribute("data-bar-kind")).toBe("range");
    expect(bar1.getAttribute("data-tone")).toBe("amber");
    expect(bar1.getAttribute("data-clipped-left")).toBe("true");
    expect(bar1.getAttribute("data-clipped-right")).toBeNull();
    expect(bar1.getAttribute("data-overdue")).toBe("true");
    expect(Number.parseFloat(bar1.style.left)).toBeCloseTo(0, 3);
    expect(Number.parseFloat(bar1.style.width)).toBeCloseTo((3 / 7) * 100, 3);

    // #2: dueDate-only on 2026-11-14 (day index 5), cobalt tone, not overdue.
    const bar2 = within(board).getByRole("button", { name: /#2 Draft the release notes, In progress/ });
    expect(bar2.getAttribute("data-bar-kind")).toBe("dueOnly");
    expect(bar2.getAttribute("data-tone")).toBe("cobalt");
    expect(bar2.getAttribute("data-overdue")).toBeNull();
    expect(Number.parseFloat(bar2.style.left)).toBeCloseTo((5 / 7) * 100, 3);
    expect(Number.parseFloat(bar2.style.width)).toBeCloseTo((1 / 7) * 100, 3);

    // #3: startDate-only on 2026-11-13 (day index 4), done -> moss tone.
    const bar3 = within(board).getByRole("button", { name: /#3 Archive the old invoices, Done/ });
    expect(bar3.getAttribute("data-bar-kind")).toBe("startOnly");
    expect(bar3.getAttribute("data-tone")).toBe("moss");
    expect(Number.parseFloat(bar3.style.left)).toBeCloseTo((4 / 7) * 100, 3);
    expect(Number.parseFloat(bar3.style.width)).toBeCloseTo((1 / 7) * 100, 3);

    // #4: right-clipped range (Nov 13..Nov 18 -> days 4..6).
    const bar4 = within(board).getByRole("button", { name: /#4 Press calibration run, In progress/ });
    expect(bar4.getAttribute("data-bar-kind")).toBe("range");
    expect(bar4.getAttribute("data-clipped-left")).toBeNull();
    expect(bar4.getAttribute("data-clipped-right")).toBe("true");
    expect(Number.parseFloat(bar4.style.left)).toBeCloseTo((4 / 7) * 100, 3);
    expect(Number.parseFloat(bar4.style.width)).toBeCloseTo((3 / 7) * 100, 3);

    // #5: outside current week -> jump button moves window to its week so its bar appears.
    const jump5 = within(board).getByRole("button", { name: /Jump to #5/ });
    expect(jump5.getAttribute("data-out-of-range")).toBe("after");
    await app.user.click(jump5);
    expect(board.getAttribute("data-window-start")).toBe("2026-11-23");
    const bar5 = within(board).getByRole("button", { name: /#5 Ship distributor cartons, To do/ });
    expect(bar5.getAttribute("data-bar-kind")).toBe("range");

    // Clicking a task bar opens TaskPeek.
    await app.user.click(bar5);
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Ship distributor cartons" }),
    ).toBeDefined();
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=timeline&task=5`);
  });

  test("reschedules start/due dates with startDate <= dueDate validation and preserves existing task fields", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });

    // Open reschedule popover for #1.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const startInput = await screen.findByLabelText("Start date of #1");
    const dueInput = screen.getByLabelText("Due date of #1");

    // Invalid range (start > due) blocks updateIssue and displays an alert.
    const updatesBefore = server.calls.filter((call) => call.method === "updateIssue").length;
    fireEvent.change(startInput, { target: { value: "2026-11-15" } });
    fireEvent.change(dueInput, { target: { value: "2026-11-10" } });
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    expect(screen.getByRole("alert").textContent).toBe("Start date must be on or before the due date.");
    expect(server.calls.filter((call) => call.method === "updateIssue").length).toBe(updatesBefore);

    // Valid range saves without losing existing labels, priority, or assignee.
    fireEvent.change(startInput, { target: { value: "2026-11-10" } });
    fireEvent.change(dueInput, { target: { value: "2026-11-13" } });
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBe("2026-11-10");
      expect(updated?.dueDate).toBe("2026-11-13");
      expect(updated?.labels).toEqual(["print"]);
      expect(updated?.priority).toBe("high");
      expect(updated?.assignee).toEqual({ type: "person", id: "usr_jonas" });
    });

    // Reopen popover and shift +1 day.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Move #1 1 day later" }));

    await waitFor(() => {
      const shifted = server.work.issues.find((issue) => issue.number === 1);
      expect(shifted?.startDate).toBe("2026-11-11");
      expect(shifted?.dueDate).toBe("2026-11-14");
      expect(shifted?.labels).toEqual(["print"]);
    });
  });

  test("schedules an unscheduled task in 1 click and reflects it immediately in List view without reload", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    const unscheduledSection = await screen.findByRole("region", { name: "Unscheduled" });
    expect(within(unscheduledSection).getByRole("button", { name: /#6 Audit paper stock/ })).toBeDefined();

    // 1-click schedule sets startDate & dueDate to Today (2026-11-14) and moves #6 onto the timeline.
    await app.user.click(within(unscheduledSection).getByRole("button", { name: /Schedule #6/ }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 6);
      expect(updated?.startDate).toBe("2026-11-14");
      expect(updated?.dueDate).toBe("2026-11-14");
    });

    const board = screen.getByRole("region", { name: "Project timeline" });
    expect(await within(board).findByRole("button", { name: /#6 Audit paper stock, To do/ })).toBeDefined();
    expect(within(unscheduledSection).getByText("All visible tasks have dates scheduled.")).toBeDefined();

    // Switch back to List view in 1 click (no reload) and confirm #6 shows its scheduled dates.
    await app.user.click(screen.getByRole("tab", { name: "List" }));
    const startCell = await screen.findByLabelText("Start date of #6");
    const dueCell = screen.getByLabelText("Due date of #6");
    expect((startCell as HTMLInputElement).value).toBe("2026-11-14");
    expect((dueCell as HTMLInputElement).value).toBe("2026-11-14");
  });

  test("renders clean EmptyState when the project has no tasks at all", async () => {
    const server = newServer();
    // Ensure prj_catalogue has zero tasks.
    for (const issue of server.work.issues) {
      if (issue.projectId === "prj_catalogue") issue.projectId = null;
    }

    await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(await screen.findByText("No tasks in this project yet")).toBeDefined();
    expect(screen.queryByRole("region", { name: "Project timeline" })).toBeNull();
  });

  test("enforces fail-closed read-only mode for a private project viewer", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });

    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    if (first === undefined || second === undefined) throw new Error("Expected seeded issues #1 and #2");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.startDate = "2026-11-11";
    first.dueDate = "2026-11-14";

    second.projectId = "prj_roadmap";
    second.columnId = "col_prj_roadmap_todo";
    second.startDate = null;
    second.dueDate = null;

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=timeline`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    expect(await screen.findByText("Read-only access")).toBeDefined();

    // Viewer can inspect bars and open TaskPeek, but cannot reschedule or schedule.
    expect(screen.queryByRole("button", { name: "Reschedule #1" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Schedule #2/ })).toBeNull();

    const board = screen.getByRole("region", { name: "Project timeline" });
    await app.user.click(
      within(board).getByRole("button", { name: /#1 Reprint the spring catalogue, To do/ }),
    );
    expect(await screen.findByRole("complementary", { name: "Issue open on the side" })).toBeDefined();
  });

  test("blocks writes and shows PartError with Retry when listIssues fails with 503, then recovers", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });
    expect(screen.getByRole("button", { name: "Reschedule #1" })).toBeDefined();
    expect(screen.getByRole("button", { name: /Schedule #6/ })).toBeDefined();

    // Trigger a 503 failure on listIssues refetch (1 initial + 3 client retries = 4).
    server.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });

    const alert = await screen.findByText("The project's tasks could not be loaded");
    expect(alert).toBeDefined();
    // Fail-closed: both Reschedule and 1-click Schedule are locked while listIssues is errored.
    expect(screen.queryByRole("button", { name: "Reschedule #1" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Schedule #6/ })).toBeNull();

    // Click Retry -> recovers and restores editing.
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Reschedule #1" })).toBeDefined();
    expect(screen.getByRole("button", { name: /Schedule #6/ })).toBeDefined();
  });

  test("invalidates getProject, listProjectMembers, listIssues, and getMe when updateIssue returns 403", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });

    const second = server.work.issues.find((issue) => issue.number === 2);
    if (second === undefined) throw new Error("Expected seeded issue #2");
    second.projectId = "prj_roadmap";
    second.columnId = "col_prj_roadmap_todo";
    second.startDate = null;
    second.dueDate = null;

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=timeline`,
      signedInAs: "usr_iris",
      server,
    });
    const scheduleBtn = await screen.findByRole("button", { name: /Schedule #2/ });

    // Record query call counts right before forcing 403 on updateIssue.
    const countMethod = (method: string) => server.calls.filter((call) => call.method === method).length;
    const beforeProject = countMethod("getProject");
    const beforeMembers = countMethod("listProjectMembers");
    const beforeIssues = countMethod("listIssues");
    const beforeMe = countMethod("getMe");

    // Demote Iris to viewer on server and force 403 on updateIssue.
    const membership = server.work.projectMembers.find(
      (member) => member.projectId === "prj_roadmap" && member.userId === "usr_iris",
    );
    if (membership !== undefined) membership.role = "viewer";
    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 1);

    await app.user.click(scheduleBtn);

    await waitFor(() => {
      expect(countMethod("getProject")).toBeGreaterThan(beforeProject);
      expect(countMethod("listProjectMembers")).toBeGreaterThan(beforeMembers);
      expect(countMethod("listIssues")).toBeGreaterThan(beforeIssues);
      expect(countMethod("getMe")).toBeGreaterThan(beforeMe);
    });

    // After revalidation resolves with viewer role, timeline locks to read-only.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Schedule #2/ })).toBeNull();
    });
    expect(screen.getByText("Read-only access")).toBeDefined();
  });

  test("preserves remote updates on the untouched date field and supports clearing a single date", async () => {
    const server = newServer();
    const { first } = seedTimelineCatalogue(server);
    // Start at 2026-11-07 .. 2026-11-11.
    first.startDate = "2026-11-07";
    first.dueDate = "2026-11-11";

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });

    // (a) Edit only startDate while dueDate changes remotely from 11/11 -> 15/11.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const startInput = (await screen.findByLabelText("Start date of #1")) as HTMLInputElement;
    const dueInput = screen.getByLabelText("Due date of #1") as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: "2026-11-08" } });

    await act(async () => {
      first.dueDate = "2026-11-15";
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });

    await waitFor(() => expect(dueInput.value).toBe("2026-11-15"));
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBe("2026-11-08");
      expect(updated?.dueDate).toBe("2026-11-15");
    });
    const lastStartOnlyPatch = [...server.calls].reverse().find((call) => call.method === "updateIssue");
    expect(lastStartOnlyPatch?.params.startDate).toBe("2026-11-08");
    expect("dueDate" in (lastStartOnlyPatch?.params ?? {})).toBe(false);

    // (b) Symmetric: edit only dueDate while startDate changes remotely from 08/11 -> 09/11.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const startInput2 = (await screen.findByLabelText("Start date of #1")) as HTMLInputElement;
    const dueInput2 = screen.getByLabelText("Due date of #1") as HTMLInputElement;
    fireEvent.change(dueInput2, { target: { value: "2026-11-14" } });

    await act(async () => {
      first.startDate = "2026-11-09";
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });

    await waitFor(() => expect(startInput2.value).toBe("2026-11-09"));
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBe("2026-11-09");
      expect(updated?.dueDate).toBe("2026-11-14");
    });
    const lastDueOnlyPatch = [...server.calls].reverse().find((call) => call.method === "updateIssue");
    expect(lastDueOnlyPatch?.params.dueDate).toBe("2026-11-14");
    expect("startDate" in (lastDueOnlyPatch?.params ?? {})).toBe(false);

    // (c) Explicit clear of a single date sends only startDate: null and keeps dueDate intact.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const startInput3 = await screen.findByLabelText("Start date of #1");
    fireEvent.change(startInput3, { target: { value: "" } });
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBeNull();
      expect(updated?.dueDate).toBe("2026-11-14");
    });
    const lastClearOnePatch = [...server.calls].reverse().find((call) => call.method === "updateIssue");
    expect(lastClearOnePatch?.params.startDate).toBeNull();
    expect("dueDate" in (lastClearOnePatch?.params ?? {})).toBe(false);
  });

  test("keeps per-task write lock active across tab switches (Timeline -> List -> Timeline) while PATCH is held", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });

    const updateGate = server.hold("updateIssue");
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Move #1 1 day later" }));

    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    });

    // Switch to List and back to Timeline while the first updateIssue is still held.
    await app.user.click(screen.getByRole("tab", { name: "List" }));
    await screen.findByRole("list", { name: "To do" });
    await app.user.click(screen.getByRole("tab", { name: "Timeline" }));
    await screen.findByRole("region", { name: "Project timeline" });

    // Reopen popover and attempt -1 day -> must stay disabled and send zero additional PATCHes.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const shiftBackBtn = (await screen.findByRole("button", {
      name: "Move #1 1 day earlier",
    })) as HTMLButtonElement;
    expect(shiftBackBtn.disabled).toBe(true);
    fireEvent.click(shiftBackBtn);
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);

    // Release the held first PATCH -> completes cleanly and re-enables the shortcut.
    await act(async () => {
      updateGate.release();
    });
    await waitFor(() => expect(shiftBackBtn.disabled).toBe(false));
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    const updated = server.work.issues.find((issue) => issue.number === 1);
    expect(updated?.startDate).toBe("2026-11-08");
    expect(updated?.dueDate).toBe("2026-11-12");
  });

  test("blocks any second write after a 403 while listIssues revalidation is held, even after hiding and re-showing via search", async () => {
    const server = newServer();
    seedTimelineCatalogue(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });

    // Hold first updateIssue with a forced 403 and hold the subsequent listIssues revalidation.
    const updateGate = server.hold("updateIssue");
    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 1);
    const listGate = server.hold("listIssues");

    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Move #1 1 day later" }));

    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    });

    await act(async () => {
      updateGate.release();
    });

    // Auth lock engages while listIssues refetch is held.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Reschedule #1" })).toBeNull();
    });

    // Hide task #1 via toolbar search, then clear search to remount its row.
    const searchInput = screen.getByRole("searchbox", { name: "Search tasks" });
    await app.user.type(searchInput, "zzz-no-match");
    await screen.findByText("Nothing matches");
    await app.user.clear(searchInput);

    // Task #1 reappears, still locked so no second write can fire while listIssues is held.
    const board = await screen.findByRole("region", { name: "Project timeline" });
    expect(
      within(board).getByRole("button", { name: /#1 Reprint the spring catalogue, To do/ }),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Reschedule #1" })).toBeNull();
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);

    await act(async () => {
      listGate.release();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Reschedule #1" })).toBeDefined();
    });
  });

  test("disables and blocks -1d/+1d shortcuts on legacy inverted date ranges until fixed manually", async () => {
    const server = newServer();
    const { first } = seedTimelineCatalogue(server);
    first.startDate = "2026-11-13";
    first.dueDate = "2026-11-11";

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=timeline`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project timeline" });

    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const shiftBackBtn = (await screen.findByRole("button", {
      name: "Move #1 1 day earlier",
    })) as HTMLButtonElement;
    const shiftForwardBtn = screen.getByRole("button", {
      name: "Move #1 1 day later",
    }) as HTMLButtonElement;

    expect(shiftBackBtn.disabled).toBe(true);
    expect(shiftForwardBtn.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Start date must be on or before the due date.");

    fireEvent.click(shiftBackBtn);
    fireEvent.click(shiftForwardBtn);
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);

    // Fix manually by setting startDate <= dueDate and applying.
    const startInput = screen.getByLabelText("Start date of #1");
    fireEvent.change(startInput, { target: { value: "2026-11-10" } });
    await app.user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const updated = server.work.issues.find((issue) => issue.number === 1);
      expect(updated?.startDate).toBe("2026-11-10");
      expect(updated?.dueDate).toBe("2026-11-11");
    });
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);

    // After manual fix, shortcuts are re-enabled.
    await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
    const fixedShiftBack = (await screen.findByRole("button", {
      name: "Move #1 1 day earlier",
    })) as HTMLButtonElement;
    const fixedShiftForward = screen.getByRole("button", {
      name: "Move #1 1 day later",
    }) as HTMLButtonElement;
    expect(fixedShiftBack.disabled).toBe(false);
    expect(fixedShiftForward.disabled).toBe(false);
  });

  test("unlocks editing on the very first valid sync after 403/503 even after leaving and returning to the project route", async () => {
    for (const status of [403, 503] as const) {
      const server = newServer();
      seedTimelineCatalogue(server);

      const app = await renderApp({
        path: `${HOME}/projects/prj_catalogue?view=timeline`,
        signedInAs: "usr_ana",
        server,
      });
      await screen.findByRole("region", { name: "Project timeline" });

      // Advance listIssues sync count multiple times before the failure.
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await app.runtime.queryClient.invalidateQueries({
            predicate: (query) => query.queryKey.includes("listIssues"),
          });
        });
      }

      // Fail updateIssue and hold listIssues revalidation while leaving to /issues.
      server.force(
        "updateIssue",
        { kind: "error", status, code: status === 403 ? "forbidden" : "unavailable" },
        1,
      );
      const listGate = server.hold("listIssues");
      await app.user.click(screen.getByRole("button", { name: "Reschedule #1" }));
      await app.user.click(await screen.findByRole("button", { name: "Move #1 1 day later" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Reschedule #1" }) === null).toBe(true),
      );

      // Leave the project route (unmounting ProjectShell), release listIssues, and return.
      await act(async () => {
        await app.runtime.router.navigate({ to: `${HOME}/issues` });
      });
      await screen.findByRole("heading", { level: 1, name: "Issues" });
      await act(async () => listGate.release());

      await act(async () => {
        await app.runtime.router.navigate({
          to: `${HOME}/projects/prj_catalogue`,
          search: { view: "timeline" },
        });
      });
      await screen.findByRole("region", { name: "Project timeline" });

      // Editing MUST unlock immediately on the first valid sync without needing 4+ extra fetches.
      expect(await screen.findByRole("button", { name: "Reschedule #1" })).toBeDefined();
      app.unmount();
    }
  }, 15_000);
});
