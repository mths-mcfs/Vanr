import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

async function openSelect(combobox: HTMLElement) {
  await act(async () => {
    combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

async function pickOption(
  app: Awaited<ReturnType<typeof renderApp>>,
  combobox: HTMLElement,
  optionName: string | RegExp,
) {
  await openSelect(combobox);
  const option = await screen.findByRole("option", { name: optionName });
  await app.user.click(option);
}

function seedCatalogueTasks(server: FakeServer) {
  const first = server.work.issues.find((issue) => issue.number === 1);
  const second = server.work.issues.find((issue) => issue.number === 2);
  const third = server.work.issues.find((issue) => issue.number === 3);
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("Expected seeded issues #1, #2, #3");
  }
  first.projectId = "prj_catalogue";
  first.columnId = "col_prj_catalogue_todo";
  first.status = "todo";
  first.priority = "high";
  first.assignee = { type: "person", id: "usr_jonas" };
  first.dueDate = "2026-11-11"; // overdue relative to TEST_NOW 2026-11-14
  first.startDate = "2026-11-08";
  first.labels = ["print"];

  second.projectId = "prj_catalogue";
  second.columnId = "col_prj_catalogue_in_progress";
  second.status = "in_progress";
  second.priority = "medium";
  second.assignee = { type: "person", id: "usr_ana" };
  second.dueDate = "2026-11-14"; // today
  second.startDate = null;
  second.labels = ["release"];

  third.projectId = "prj_catalogue";
  third.columnId = "col_prj_catalogue_done";
  third.status = "done";
  third.priority = "none";
  third.assignee = null;
  third.dueDate = "2026-11-20"; // upcoming
  third.startDate = null;
  third.labels = [];

  return { first, second, third };
}

describe("ProjectListView grouping and sorting", () => {
  test("groups by status, assignee, priority, dueDate, and flat list, with collapsible groups", async () => {
    const server = newServer();
    const { first, second, third } = seedCatalogueTasks(server);
    // Add a fourth task with no due date so all 4 dueDate buckets appear.
    server.work.issues.push({
      ...third,
      id: "iss_nodate",
      number: 4,
      title: "Paper inventory check",
      columnId: "col_prj_catalogue_todo",
      status: "todo",
      priority: "urgent",
      assignee: null,
      dueDate: null,
      startDate: null,
      labels: [],
      boardPosition: 2048,
      updatedAt: "2026-11-14T11:30:00.000Z",
    });

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    // Default grouping: status (in project status position order)
    const todoList = await screen.findByRole("list", { name: "To do" });
    expect(within(todoList).getByRole("button", { name: /#1 Reprint the spring catalogue/ })).toBeDefined();
    expect(within(todoList).getByRole("button", { name: /#4 Paper inventory check/ })).toBeDefined();

    // Collapsing a group hides its tasks while keeping the header toggle and count visible.
    const todoToggle = screen.getByRole("button", { name: "Toggle To do group" });
    expect(todoToggle.getAttribute("aria-expanded")).toBe("true");
    await app.user.click(todoToggle);
    expect(todoToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "To do" }) === null).toBe(true);
    await app.user.click(todoToggle);
    expect(await screen.findByRole("list", { name: "To do" })).toBeDefined();

    const groupBySelect = screen.getByRole("combobox", { name: "Group by" });

    // Group by assignee
    await pickOption(app, groupBySelect, "Assignee");
    expect(
      within(await screen.findByRole("list", { name: "Ana Beatriz Souza" })).getByRole("button", {
        name: /#2 Draft the release notes/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Jonas Lind" })).getByRole("button", {
        name: /#1 Reprint the spring catalogue/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Unassigned" })).getByRole("button", {
        name: /#4 Paper inventory check/,
      }),
    ).toBeDefined();

    // Group by priority (including Normal for medium and No priority for none)
    await pickOption(app, groupBySelect, "Priority");
    expect(
      within(await screen.findByRole("list", { name: "Urgent" })).getByRole("button", {
        name: /#4 Paper inventory check/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "High" })).getByRole("button", {
        name: /#1 Reprint the spring catalogue/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Normal" })).getByRole("button", {
        name: /#2 Draft the release notes/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "No priority" })).getByRole("button", {
        name: /#3 Archive the old invoices/,
      }),
    ).toBeDefined();

    // Group by due date (Overdue / Today / Upcoming / No due date)
    await pickOption(app, groupBySelect, "Due date");
    expect(
      within(await screen.findByRole("list", { name: "Overdue" })).getByRole("button", {
        name: /#1 Reprint the spring catalogue/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Today" })).getByRole("button", {
        name: /#2 Draft the release notes/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Upcoming" })).getByRole("button", {
        name: /#3 Archive the old invoices/,
      }),
    ).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "No due date" })).getByRole("button", {
        name: /#4 Paper inventory check/,
      }),
    ).toBeDefined();

    // Flat list ("none") + Sort by title
    await pickOption(app, groupBySelect, "None (flat list)");
    const flatList = await screen.findByRole("list", { name: "Spring catalogue" });
    expect(within(flatList).getAllByRole("listitem")).toHaveLength(4);

    await pickOption(app, screen.getByRole("combobox", { name: "Sort by" }), "Title");
    const titles = within(screen.getByRole("list", { name: "Spring catalogue" }))
      .getAllByRole("button", { name: /^#\d+ / })
      .map((btn) => btn.textContent?.trim());
    expect(titles).toEqual([
      `#${third.number} ${third.title}`,
      `#${second.number} ${second.title}`,
      "#4 Paper inventory check",
      `#${first.number} ${first.title}`,
    ]);
  }, 15_000);
});

describe("ProjectListView deduplicated subtask nesting", () => {
  test("nests subtasks up to 3 levels ordered by subtaskPosition without root duplication, and keeps orphan subtasks visible when filtered", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.issues = [first];

    // Create 3 levels of subtasks under #1 in the same status group ("To do"), with explicit subtaskPosition ordering.
    const makeSub = (
      id: string,
      number: number,
      title: string,
      parentId: string,
      subtaskPosition: number,
    ) => {
      server.work.issues.push({
        ...first,
        id,
        number,
        title,
        labels: number === 13 ? ["needle-tag"] : [],
        subtaskPosition,
        boardPosition: number * 100,
      });
      server.work.extras.parents.set(id, parentId);
    };

    makeSub("iss_sub_b", 11, "Level 1 second", first.id, 200);
    makeSub("iss_sub_a", 12, "Level 1 first", first.id, 100);
    makeSub("iss_sub_l2", 13, "Level 2 child", "iss_sub_a", 100);
    makeSub("iss_sub_l3", 14, "Level 3 leaf", "iss_sub_l2", 100);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    const todoList = await screen.findByRole("list", { name: "To do" });

    // Every task appears exactly once (no root duplication) in hierarchical order sorted by subtaskPosition.
    const orderedButtons = within(todoList)
      .getAllByRole("button", { name: /^#\d+ / })
      .map((btn) => btn.textContent?.trim());
    expect(orderedButtons).toEqual([
      "#1 Reprint the spring catalogue",
      "#12 Level 1 first",
      "#13 Level 2 child",
      "#14 Level 3 leaf",
      "#11 Level 1 second",
    ]);

    // Depths 0..3 are preserved on the rendered rows.
    const depths = within(todoList)
      .getAllByRole("listitem")
      .map((item) => item.querySelector(".project-list__row")?.getAttribute("data-depth"));
    expect(depths).toEqual(["0", "1", "2", "3", "1"]);

    // Collapsing #1 hides all nested subtasks; expanding brings them back.
    await app.user.click(within(todoList).getByRole("button", { name: "Collapse subtasks of #1" }));
    expect(within(todoList).getAllByRole("listitem")).toHaveLength(1);
    await app.user.click(within(todoList).getByRole("button", { name: "Expand subtasks of #1" }));
    expect(within(todoList).getAllByRole("listitem")).toHaveLength(5);

    // Searching by tag matches only #13 (excluding parent #12), keeping #13 visible at top level with subtle parent ref.
    await app.user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "needle-tag");
    await waitFor(() => expect(within(todoList).getAllByRole("listitem")).toHaveLength(1));
    expect(within(todoList).getByRole("button", { name: /#13 Level 2 child/ })).toBeDefined();
    expect(within(todoList).getByText("Subtask of #12 Level 1 first")).toBeDefined();
  }, 15_000);
});

describe("ProjectListView quick-add, inline editing, and TaskPeek", () => {
  test("quick-add inherits the active group's field (status and priority) and creates on Enter without reload", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "In progress" });

    // Quick-add inside "In progress" status group inherits columnId = col_prj_catalogue_in_progress.
    await app.user.click(screen.getByRole("button", { name: "Add task in In progress" }));
    const statusInput = await screen.findByRole("textbox", { name: "Add task in In progress" });
    await app.user.type(statusInput, "Check color proofs{Enter}");

    await waitFor(() => {
      const created = server.work.issues.find((issue) => issue.title === "Check color proofs");
      expect(created?.projectId).toBe("prj_catalogue");
      expect(created?.columnId).toBe("col_prj_catalogue_in_progress");
    });

    // Switch to Priority grouping and quick-add inside "High" -> inherits priority = "high".
    await pickOption(app, screen.getByRole("combobox", { name: "Group by" }), "Priority");
    await app.user.click(await screen.findByRole("button", { name: "Add task in High" }));
    const priorityInput = await screen.findByRole("textbox", { name: "Add task in High" });
    await app.user.type(priorityInput, "Approve paper shipment{Enter}");

    await waitFor(() => {
      const created = server.work.issues.find((issue) => issue.title === "Approve paper shipment");
      expect(created?.projectId).toBe("prj_catalogue");
      expect(created?.priority).toBe("high");
    });
  });

  test("edits status, assignee, priority (including Normal for medium), dates (blocking startDate > dueDate), and tags inline while keeping selection across TaskPeek", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    // Add a work tag so inline tags popover can toggle it.
    server.work.workTags.push({
      id: "wtag_urgent_press",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "press",
      color: "cobalt",
      createdAt: AT,
    });

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Status inline edit: offers ONLY prj_catalogue statuses (not workspace global columns).
    const statusSelect = screen.getByRole("combobox", { name: "Status of #1" });
    await openSelect(statusSelect);
    const statusOptions = (await screen.findAllByRole("option")).map((el) => el.textContent);
    expect(statusOptions).toEqual(["To do", "In progress", "In review", "Done", "Canceled"]);
    await app.user.click(screen.getByRole("option", { name: "In review" }));
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 1)?.columnId).toBe(
        "col_prj_catalogue_reviewing",
      ),
    );

    // Priority inline edit: includes Normal for medium and preserves No priority (none).
    const prioritySelect = screen.getByRole("combobox", { name: "Priority of #1" });
    await openSelect(prioritySelect);
    expect((await screen.findAllByRole("option")).map((el) => el.textContent)).toEqual([
      "Urgent",
      "High",
      "Normal",
      "Low",
      "No priority",
    ]);
    await app.user.click(screen.getByRole("option", { name: "Normal" }));
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 1)?.priority).toBe("medium"),
    );

    // Date range validation: setting startDate > dueDate (2026-11-11) shows alert and does NOT call updateIssue.
    const updatesBeforeInvalid = server.calls.filter((call) => call.method === "updateIssue").length;
    const startInput = screen.getByLabelText("Start date of #1");
    fireEvent.change(startInput, { target: { value: "2026-11-20" } });
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByText("Start date must be on or before the due date.")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "updateIssue").length).toBe(updatesBeforeInvalid);

    // Setting a valid startDate <= dueDate clears error and updates server.
    fireEvent.change(startInput, { target: { value: "2026-11-09" } });
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 1)?.startDate).toBe("2026-11-09"),
    );

    // Inline tag toggle via popover.
    await app.user.click(screen.getByRole("button", { name: "Tags of #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag press" }));
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 1)?.labels).toContain("press"),
    );

    // Select #1, then click title to open TaskPeek: selection and toolbar state stay intact.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    expect(await screen.findByText("1 selected")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: /#1 Reprint the spring catalogue/ }));
    expect(await screen.findByRole("complementary", { name: "Issue open on the side" })).toBeDefined();
    expect(screen.getByText("1 selected")).toBeDefined();
  }, 15_000);
});

describe("ProjectToolbar filters, saved views, and archived restore", () => {
  test("saves and applies layout-only saved views (without filter rules) and deletes them", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Change layout only (groupBy=priority, sortBy=dueDate) with zero filter rules.
    await pickOption(app, screen.getByRole("combobox", { name: "Group by" }), "Priority");
    await pickOption(app, screen.getByRole("combobox", { name: "Sort by" }), "Due date");

    // Open Saved views menu -> Save current view...
    await app.user.click(screen.getByRole("button", { name: "Saved views" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Save current view…" }));
    const dialog = await screen.findByRole("dialog", { name: "Save project view" });
    await app.user.type(within(dialog).getByRole("textbox", { name: "View name" }), "Priority board");
    await app.user.click(within(dialog).getByRole("button", { name: "Save the view" }));

    await waitFor(() => {
      const saved = server.work.extras.views.find((v) => v.name === "Priority board");
      expect(saved?.projectId).toBe("prj_catalogue");
      expect(saved?.groupBy).toBe("priority");
      expect(saved?.sortBy?.[0]?.key).toBe("dueDate");
      expect(saved?.filter.rules).toEqual([]);
    });

    // Reset to default layout, then re-apply the saved view to confirm layout restores.
    await app.user.click(screen.getByRole("button", { name: "Priority board" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Default layout" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Group by" }).textContent).toBe("Status"),
    );

    await app.user.click(screen.getByRole("button", { name: "Saved views" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Priority board" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Group by" }).textContent).toBe("Priority"),
    );
    expect(screen.getByRole("combobox", { name: "Sort by" }).textContent).toBe("Due date");

    // Delete the saved view.
    await app.user.click(screen.getByRole("button", { name: "Priority board" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Remove this view" }));
    await waitFor(() =>
      expect(server.work.extras.views.some((v) => v.name === "Priority board")).toBe(false),
    );
  }, 15_000);

  test("filters tasks with the project-scoped FilterBuilder using custom project statuses", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    const catProgress = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_in_progress");
    if (catProgress !== undefined) catProgress.name = "On press";

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    await app.user.click(screen.getByRole("button", { name: "Filter" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter" });
    await app.user.click(within(dialog).getByRole("button", { name: "Add a rule" }));
    await pickOption(app, within(dialog).getByRole("combobox", { name: "What" }), "Column");
    await pickOption(app, within(dialog).getByRole("combobox", { name: "Value" }), "On press");
    await app.user.click(within(dialog).getByRole("button", { name: "Done" }));

    // Only #2 ("On press") remains visible.
    expect(screen.getByRole("button", { name: /#2 Draft the release notes/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: /#1 Reprint the spring catalogue/ }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Filter (1)" })).toBeDefined();
  });

  test("toggles Archived tasks and restores an archived task inline", async () => {
    const server = newServer();
    const { third } = seedCatalogueTasks(server);
    third.archivedAt = AT;

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });
    // Archived task #3 is hidden by default.
    expect(screen.queryByRole("button", { name: /#3 Archive the old invoices/ }) === null).toBe(true);

    // Toggle Archived switch -> calls listIssues with includeArchived=true and shows badge + Restore button.
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    const doneList = await screen.findByRole("list", { name: "Done" });
    expect(within(doneList).getByRole("button", { name: /#3 Archive the old invoices/ })).toBeDefined();
    expect(within(doneList).getByText("Archived")).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Restore #3" }));
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 3)?.archivedAt ?? null).toBeNull(),
    );
  });
});

describe("BulkActionBar atomic bulk actions", () => {
  test("updates status, priority, moves to another editable project, archives, and surfaces atomic rollback errors", async () => {
    const server = newServer();
    const { first, second, third } = seedCatalogueTasks(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Select #1 and #2.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    await app.user.click(screen.getByRole("checkbox", { name: "Select #2 Draft the release notes" }));

    const bulkBar = await screen.findByRole("region", { name: "Bulk actions" });
    expect(within(bulkBar).getByText("2 selected")).toBeDefined();

    // Bulk status change clears selection on success.
    await pickOption(app, within(bulkBar).getByRole("combobox", { name: "Set status" }), "In review");
    await waitFor(() => {
      expect(server.work.issues.find((i) => i.id === first.id)?.columnId).toBe("col_prj_catalogue_reviewing");
      expect(server.work.issues.find((i) => i.id === second.id)?.columnId).toBe(
        "col_prj_catalogue_reviewing",
      );
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Bulk actions" }) === null).toBe(true));

    // Select #1 and #2 again -> bulk priority change.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    await app.user.click(screen.getByRole("checkbox", { name: "Select #2 Draft the release notes" }));
    const bar2 = await screen.findByRole("region", { name: "Bulk actions" });
    await pickOption(app, within(bar2).getByRole("combobox", { name: "Set priority" }), "Urgent");
    await waitFor(() => {
      expect(server.work.issues.find((i) => i.id === first.id)?.priority).toBe("urgent");
      expect(server.work.issues.find((i) => i.id === second.id)?.priority).toBe("urgent");
    });

    // Atomic error handling: attach a subtask to #1 so moving #1 + #2 to another project fails with 409 issue.has_subtasks.
    server.work.extras.parents.set(third.id, first.id);
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    await app.user.click(screen.getByRole("checkbox", { name: "Select #2 Draft the release notes" }));
    const bar3 = await screen.findByRole("region", { name: "Bulk actions" });
    await app.user.click(within(bar3).getByRole("button", { name: "Move to project" }));
    await app.user.click(await screen.findByRole("button", { name: "Q4 roadmap" }));

    expect(
      await within(bar3).findByText("Move or detach subtasks before moving this task to another project."),
    ).toBeDefined();
    // Atomic rollback: neither #1 nor #2 moved, and selection remains intact.
    expect(server.work.issues.find((i) => i.id === first.id)?.projectId).toBe("prj_catalogue");
    expect(server.work.issues.find((i) => i.id === second.id)?.projectId).toBe("prj_catalogue");
    expect(within(bar3).getByText("2 selected")).toBeDefined();

    // Detach subtask, then move #2 alone to Q4 roadmap -> succeeds and remaps status.
    server.work.extras.parents.delete(third.id);
    await app.user.click(within(bar3).getByRole("button", { name: "Clear selection" }));
    await app.user.click(screen.getByRole("checkbox", { name: "Select #2 Draft the release notes" }));
    const bar4 = await screen.findByRole("region", { name: "Bulk actions" });
    await app.user.click(within(bar4).getByRole("button", { name: "Move to project" }));
    await app.user.click(await screen.findByRole("button", { name: "Q4 roadmap" }));
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === second.id)?.projectId).toBe("prj_roadmap"),
    );

    // Bulk archive #1.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    const bar5 = await screen.findByRole("region", { name: "Bulk actions" });
    await app.user.click(within(bar5).getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === first.id)?.archivedAt ?? null).not.toBeNull(),
    );
  }, 15_000);
});

describe("ProjectListView fail-closed private viewer mode", () => {
  test("locks inline cells, quick-add, bulk checkboxes, and saved view mutations for a private project viewer", async () => {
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
    first.status = "todo";
    first.priority = "high";

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=list`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await screen.findByRole("button", { name: /#1 Reprint the spring catalogue/ });

    // No inline editable comboboxes/date inputs/tag add buttons, no checkboxes, no quick-add, no bulk bar.
    expect(screen.queryByRole("combobox", { name: "Status of #1" }) === null).toBe(true);
    expect(screen.queryByRole("combobox", { name: "Assignee of #1" }) === null).toBe(true);
    expect(screen.queryByRole("combobox", { name: "Priority of #1" }) === null).toBe(true);
    expect(screen.queryByLabelText("Start date of #1") === null).toBe(true);
    expect(screen.queryByLabelText("Due date of #1") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Tags of #1" }) === null).toBe(true);
    expect(screen.queryByRole("checkbox") === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Add task in/ }) === null).toBe(true);
    expect(screen.queryByRole("region", { name: "Bulk actions" }) === null).toBe(true);

    // Saved views menu opens for reading/applying, but hides Save current view.
    await app.user.click(screen.getByRole("button", { name: "Saved views" }));
    expect(await screen.findByRole("menuitemradio", { name: "Default layout" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Save current view…" }) === null).toBe(true);
  });

  test("restricts assignee options on a private project strictly to private project members", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.status = "todo";
    first.assignee = null;

    await renderApp({ path: `${HOME}/projects/prj_roadmap?view=list`, signedInAs: "usr_iris", server });
    const assigneeSelect = await screen.findByRole("combobox", { name: "Assignee of #1" });
    await openSelect(assigneeSelect);
    const options = (await screen.findAllByRole("option")).map((el) => el.textContent);
    // Only private members (Ana and Iris) + Unassigned are offered — never non-members Jonas or Tomás.
    expect(options).toEqual(["Unassigned", "Ana Beatriz Souza", "Íris Valença"]);
  });
});

describe("PR-9 review regression guards (S1-S9)", () => {
  test("S1: intersects selection with current project/archived scope while preserving selection across local search", async () => {
    const server = newServer();
    const { first, third } = seedCatalogueTasks(server);
    third.archivedAt = AT;

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Show archived tasks and select both active #1 and archived #3.
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    await screen.findByRole("button", { name: /#3 Archive the old invoices/ });
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    await app.user.click(screen.getByRole("checkbox", { name: "Select #3 Archive the old invoices" }));
    expect(await screen.findByText("2 selected")).toBeDefined();

    // Local search narrows visible rows to #1 but preserves both selected IDs.
    const searchBox = screen.getByRole("searchbox", { name: "Search tasks" });
    await app.user.type(searchBox, "Reprint");
    expect(screen.getByText("2 selected")).toBeDefined();
    await app.user.clear(searchBox);

    // Turning Archived OFF immediately drops #3 from selection before displaying or sending bulk.
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    await waitFor(() => expect(screen.getByText("1 selected")).toBeDefined());

    const bar = screen.getByRole("region", { name: "Bulk actions" });
    await pickOption(app, within(bar).getByRole("combobox", { name: "Set priority" }), "Low");
    await waitFor(() => expect(server.work.issues.find((i) => i.id === first.id)?.priority).toBe("low"));
    // Archived #3 was NOT sent in bulk and keeps its original priority.
    expect(server.work.issues.find((i) => i.id === third.id)?.priority).toBe("none");
  });

  test("S2: preserves confirmed tag after listIssues 503 revalidation failure, blocks stale writes with retry, then keeps both tags", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.workTags.push(
      {
        id: "wtag_press",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "press",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtag_release",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "release",
        color: "moss",
        createdAt: AT,
      },
    );

    let failListIssues = false;
    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (failListIssues && parsed.pathname.endsWith("/issues") && (init?.method ?? "GET") === "GET") {
          return Response.json(
            { error: { code: "unavailable", message: "Service unavailable" } },
            { status: 503 },
          );
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Force listIssues revalidation after PATCH to fail with 503.
    failListIssues = true;
    await app.user.click(screen.getByRole("button", { name: "Tags of #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag press" }));

    // Confirmed tag `press` is preserved in UI, sync error + Retry appears, and stale writes lock.
    await waitFor(() => expect(screen.getByText("The project's tasks could not be loaded")).toBeDefined());
    expect(screen.getByText("press")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Tags of #1" }) === null).toBe(true);

    // Clicking Retry recovers list sync and re-enables writes; adding `release` keeps `press`.
    failListIssues = false;
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    const tagsBtn = await screen.findByRole("button", { name: "Tags of #1" });
    await app.user.click(tagsBtn);
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag release" }));

    await waitFor(() => {
      const updated = server.work.issues.find((i) => i.id === first.id);
      expect(updated?.labels).toEqual(["print", "press", "release"]);
    });
  }, 15_000);

  test("S2b: serializes per-issue PATCHes and never unlocks sync error before a real successful listIssues fetch", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.workTags.push(
      {
        id: "wtag_press",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "press",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtag_release",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "release",
        color: "moss",
        createdAt: AT,
      },
    );

    let releasePriorityPatch = () => {};
    const priorityGate = new Promise<void>((resolve) => {
      releasePriorityPatch = resolve;
    });
    let holdFirstPriorityPatch = true;
    let failListIssues = false;
    const patchBodies: Record<string, unknown>[] = [];

    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (failListIssues && parsed.pathname.endsWith("/issues") && (init?.method ?? "GET") === "GET") {
          return Response.json(
            { error: { code: "unavailable", message: "Service unavailable" } },
            { status: 503 },
          );
        }
        if (parsed.pathname.endsWith(`/issues/${first.id}`) && init?.method === "PATCH") {
          const parsedBody =
            typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
          patchBodies.push(parsedBody);
          if (holdFirstPriorityPatch && "priority" in parsedBody) {
            holdFirstPriorityPatch = false;
            await priorityGate;
          }
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // 1. Change priority on #1 and hold its PATCH in flight (still has labels: ["print"]).
    await pickOption(app, screen.getByRole("combobox", { name: "Priority of #1" }), "Urgent");
    await waitFor(() => expect(patchBodies).toHaveLength(1));

    // 2. While priority PATCH is held, add tag `press` (queued behind priority) and fail listIssues with 503.
    failListIssues = true;
    await app.user.click(screen.getByRole("button", { name: "Tags of #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag press" }));
    // Because PATCHes are serialized per issueId, the labels PATCH has not overtaken priority.
    expect(patchBodies).toHaveLength(1);

    // 3. Release priority PATCH -> priority finishes, then queued `press` PATCH runs, then listIssues fails 503.
    await act(async () => releasePriorityPatch());
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    await waitFor(() => expect(screen.getByText("The project's tasks could not be loaded")).toBeDefined());
    expect(screen.getByText("press")).toBeDefined();
    // Writes MUST stay locked until a real listIssues fetch succeeds.
    expect(screen.queryByRole("button", { name: "Tags of #1" }) === null).toBe(true);

    // 4. Retry listIssues -> unlocks writes -> adding `release` preserves `press` and sends all three labels.
    failListIssues = false;
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    const tagsBtn = await screen.findByRole("button", { name: "Tags of #1" });
    await app.user.click(tagsBtn);
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag release" }));

    await waitFor(() => {
      const updated = server.work.issues.find((i) => i.id === first.id);
      expect(updated?.priority).toBe("urgent");
      expect(updated?.labels).toEqual(["print", "press", "release"]);
    });
  }, 15_000);

  test("S3c: keeps project mounted in read-only mode with Retry and preserves quick-add draft across transient 503 on getProject", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Open quick-add in "To do" and type a draft.
    await app.user.click(screen.getByRole("button", { name: "Add task in To do" }));
    const draftInput = await screen.findByRole("textbox", { name: "Add task in To do" });
    await app.user.type(draftInput, "Keep my draft across 503");

    // Force four 503s on getProject revalidation -> list stays mounted read-only with error + Retry and draft intact.
    server.force("getProject", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getProject"),
      });
    });

    await waitFor(() => expect(screen.getByText("This project could not be loaded")).toBeDefined());
    expect(screen.getByRole("button", { name: /#1 Reprint the spring catalogue/ })).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Status of #1" }) === null).toBe(true);
    expect((screen.getByRole("textbox", { name: "Add task in To do" }) as HTMLInputElement).value).toBe(
      "Keep my draft across 503",
    );
    expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);

    // Click Retry -> recovers getProject, unlocks writes, and preserves the draft so submitting creates the task.
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("This project could not be loaded") === null).toBe(true));
    expect((screen.getByRole("textbox", { name: "Add task in To do" }) as HTMLInputElement).value).toBe(
      "Keep my draft across 503",
    );
    const addButton = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    await waitFor(() => expect(addButton.disabled).toBe(false));
    await app.user.click(addButton);
    await waitFor(() =>
      expect(server.work.issues.some((issue) => issue.title === "Keep my draft across 503")).toBe(true),
    );
  }, 15_000);

  test("S3a: locks writes during listProjectMembers revalidation after editor->viewer demotion while preserving drafts", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.status = "todo";

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=list`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("combobox", { name: "Status of #1" });

    // Open quick-add and type a draft before revalidation triggers.
    await app.user.click(screen.getByRole("button", { name: "Add task in To do" }));
    const draftInput = await screen.findByRole("textbox", { name: "Add task in To do" });
    await app.user.type(draftInput, "Draft survives lock");

    // Demote Iris to viewer on server and hold listProjectMembers during revalidation (don't await invalidate).
    const irisMembership = server.work.projectMembers.find(
      (m) => m.projectId === "prj_roadmap" && m.userId === "usr_iris",
    );
    if (irisMembership !== undefined) irisMembership.role = "viewer";
    const membersGate = server.hold("listProjectMembers");
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listProjectMembers"),
      });
    });

    // While revalidating: writes lock immediately, cached task stays readable, and quick-add draft is preserved.
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Status of #1" }) === null).toBe(true));
    expect(screen.getByRole("button", { name: /#1 Reprint the spring catalogue/ })).toBeDefined();
    expect((screen.getByRole("textbox", { name: "Add task in To do" }) as HTMLInputElement).value).toBe(
      "Draft survives lock",
    );
    expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);

    // Release revalidation -> settled as viewer, stays locked.
    await act(async () => membersGate.release());
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Status of #1" }) === null).toBe(true));
  });

  test("S3b: locks writes for workspace admin when enabled listProjectMembers returns 503", async () => {
    const adminServer = newServer();
    const adminTask = adminServer.work.issues.find((issue) => issue.number === 1);
    if (adminTask === undefined) throw new Error("Expected seeded issue #1");
    adminTask.projectId = "prj_roadmap";
    adminTask.columnId = "col_prj_roadmap_todo";
    adminTask.status = "todo";
    adminServer.force("listProjectMembers", { kind: "error", status: 503, code: "unavailable" }, 10);

    await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=list`,
      signedInAs: "usr_ana",
      server: adminServer,
    });
    await screen.findByRole("button", { name: /#1 Reprint the spring catalogue/ });
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Status of #1" }) === null).toBe(true));
    expect(screen.queryByRole("checkbox") === null).toBe(true);
  });

  test("S4: Move to project waits for fresh member resolution and surfaces errors instead of stale cache or false empty", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_iris", server });
    await screen.findByRole("list", { name: "To do" });
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    const bar = await screen.findByRole("region", { name: "Bulk actions" });

    // Force 503 on private target's listProjectMembers -> error with Retry, NEVER false empty state.
    server.force("listProjectMembers", { kind: "error", status: 503, code: "unavailable" }, 4);
    await app.user.click(within(bar).getByRole("button", { name: "Move to project" }));
    expect(await screen.findByText("Could not load target projects")).toBeDefined();
    expect(screen.queryByText("No other editable projects available.") === null).toBe(true);

    // Retry while holding response -> shows loading (not stale target), then offers Q4 roadmap once fresh.
    const gate = server.hold("listProjectMembers");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByRole("button", { name: "Q4 roadmap" }) === null).toBe(true);
    await act(async () => gate.release());

    await app.user.click(await screen.findByRole("button", { name: "Q4 roadmap" }));
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === first.id)?.projectId).toBe("prj_roadmap"),
    );
  });

  test("S5: displays historical former-member assignee separately without offering them in picker or assignee group quick-add", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.status = "todo";
    // Jonas is NOT a member of private prj_roadmap (historical assignee).
    first.assignee = { type: "person", id: "usr_jonas" };

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=list`,
      signedInAs: "usr_iris",
      server,
    });
    const assigneeSelect = await screen.findByRole("combobox", { name: "Assignee of #1" });

    // Historical assignee is shown separately, and NOT reinserted as a selectable option.
    expect(screen.getByText("Jonas Lind (former member)")).toBeDefined();
    await openSelect(assigneeSelect);
    const options = (await screen.findAllByRole("option")).map((el) => el.textContent);
    expect(options).toEqual(["Unassigned", "Ana Beatriz Souza", "Íris Valença"]);
    await app.user.keyboard("{Escape}");

    // Group by Assignee: former member's group does NOT offer quick-add.
    await pickOption(app, screen.getByRole("combobox", { name: "Group by" }), "Assignee");
    await screen.findByRole("list", { name: "Jonas Lind" });
    expect(screen.queryByRole("button", { name: "Add task in Jonas Lind" }) === null).toBe(true);
  });

  test("S6: concurrent row edit does not strand Restore button loading state", async () => {
    const server = newServer();
    const { first, third } = seedCatalogueTasks(server);
    third.archivedAt = AT;

    let releaseRestore = () => {};
    const restorePromise = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let holdRestore = true;
    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (holdRestore && parsed.pathname.endsWith(`/issues/${third.id}`) && init?.method === "PATCH") {
          holdRestore = false;
          await restorePromise;
          return Response.json(
            { error: { code: "unavailable", message: "Service unavailable" } },
            { status: 503 },
          );
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    const restoreBtn = await screen.findByRole("button", { name: "Restore #3" });

    // Start restoring #3 (held), then concurrently edit #1's priority on the same list.
    await app.user.click(restoreBtn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Restore #3" }).getAttribute("aria-busy")).toBe("true"),
    );
    await pickOption(app, screen.getByRole("combobox", { name: "Priority of #1" }), "Urgent");
    await waitFor(() => expect(server.work.issues.find((i) => i.id === first.id)?.priority).toBe("urgent"));

    // Release restore #3 (fails with 503 so button stays mounted) -> loading state MUST clear cleanly.
    await act(async () => releaseRestore());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Restore #3" }).getAttribute("aria-busy")).toBeNull(),
    );
  });

  test("S7: validates bulk dates against retained task dates and locks sibling date input while a row date edit is in flight", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server); // #1 has startDate 2026-11-08, dueDate 2026-11-11

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Row concurrency: while startDate PATCH is held, dueDate input on the same row is disabled.
    const patchGate = server.hold("updateIssue");
    const startInput = screen.getByLabelText("Start date of #1");
    const dueInput = screen.getByLabelText("Due date of #1") as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: "2026-11-10" } });
    await waitFor(() => expect(dueInput.disabled).toBe(true));
    await act(async () => patchGate.release());
    await waitFor(() => expect(dueInput.disabled).toBe(false));

    // Bulk dates: setting startDate=2026-11-15 without changing/clearing #1's dueDate (2026-11-11) is blocked before POST.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    const bar = await screen.findByRole("region", { name: "Bulk actions" });
    await app.user.click(within(bar).getByRole("button", { name: "Dates" }));
    const bulkStart = await screen.findByLabelText("Start");
    fireEvent.change(bulkStart, { target: { value: "2026-11-15" } });
    const bulkCallsBefore = server.calls.filter((call) => call.method === "bulkUpdateIssues").length;
    await app.user.click(screen.getByRole("button", { name: "Apply dates" }));
    expect(await screen.findByText("Start date must be on or before the due date.")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "bulkUpdateIssues").length).toBe(bulkCallsBefore);

    // Explicitly clearing dueDate makes startDate=2026-11-15 valid and sends POST.
    await app.user.click(screen.getByRole("checkbox", { name: "Clear due date" }));
    await app.user.click(screen.getByRole("button", { name: "Apply dates" }));
    await waitFor(() => {
      const updated = server.work.issues.find((i) => i.id === first.id);
      expect(updated?.startDate).toBe("2026-11-15");
      expect(updated?.dueDate).toBeNull();
    });
  });

  test("S8: bulk success removes only processed IDs and preserves tasks selected while request was in flight", async () => {
    const server = newServer();
    const { first, second } = seedCatalogueTasks(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Select #1 and start bulk priority update while holding the POST.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #1 Reprint the spring catalogue" }));
    const bar = await screen.findByRole("region", { name: "Bulk actions" });
    const bulkGate = server.hold("bulkUpdateIssues");
    await pickOption(app, within(bar).getByRole("combobox", { name: "Set priority" }), "Low");

    // While #1's bulk request is in flight, select #2.
    await app.user.click(screen.getByRole("checkbox", { name: "Select #2 Draft the release notes" }));
    expect(within(bar).getByText("2 selected")).toBeDefined();

    // Release POST for #1: only #1 updates and clears; #2 stays selected!
    await act(async () => bulkGate.release());
    await waitFor(() => expect(server.work.issues.find((i) => i.id === first.id)?.priority).toBe("low"));
    expect(server.work.issues.find((i) => i.id === second.id)?.priority).toBe("medium");
    await waitFor(() => expect(screen.getByText("1 selected")).toBeDefined());
  });

  test("S9: allows a sector lead to update and delete another member's shared saved view on a non-private project", async () => {
    const server = newServer();
    seedCatalogueTasks(server);
    // Make Iris lead of the existing sec_print sector (prj_catalogue's sector) and add a shared view authored by Ana.
    const existingSector = server.work.sectors.find((s) => s.id === "sec_print");
    if (existingSector !== undefined) {
      if (!existingSector.memberIds.includes("usr_iris")) existingSector.memberIds.push("usr_iris");
      if (!existingSector.leadIds.includes("usr_iris")) existingSector.leadIds.push("usr_iris");
    } else {
      server.work.sectors.push({
        id: "sec_print",
        workspaceId: "workspace_birchwood",
        archivedAt: null,
        memberIds: ["usr_ana", "usr_iris"],
        leadIds: ["usr_iris"],
      });
    }
    server.work.extras.views.push({
      id: "iview_shared_ana",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "Team triage",
      filter: { match: "all", rules: [] },
      viewType: "list",
      groupBy: "priority",
      sortBy: [{ key: "manual", dir: "asc" }],
      columns: null,
      shared: true,
      createdBy: "usr_ana",
      createdAt: AT,
      updatedAt: AT,
    });
    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (parsed.pathname.endsWith("/sectors/sec_print/members") && (init?.method ?? "GET") === "GET") {
          return Response.json({
            members: [
              { sectorId: "sec_print", userId: "usr_iris", role: "lead", createdAt: AT },
              { sectorId: "sec_print", userId: "usr_ana", role: "member", createdAt: AT },
            ],
          });
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_iris", server });
    await screen.findByRole("list", { name: "To do" });

    // Select Ana's shared view as sector lead Iris -> Update and Remove are available and succeed.
    await app.user.click(screen.getByRole("button", { name: "Saved views" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: /Team triage/ }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Group by" }).textContent).toBe("Priority"),
    );

    await pickOption(app, screen.getByRole("combobox", { name: "Sort by" }), "Title");
    await app.user.click(screen.getByRole("button", { name: "Team triage" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Update this view" }));
    await waitFor(() =>
      expect(server.work.extras.views.find((v) => v.id === "iview_shared_ana")?.sortBy?.[0]?.key).toBe(
        "title",
      ),
    );

    await app.user.click(screen.getByRole("button", { name: "Team triage" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Remove this view" }));
    await waitFor(() =>
      expect(server.work.extras.views.some((v) => v.id === "iview_shared_ana")).toBe(false),
    );
  }, 15_000);

  test("S2c: toggling Archived while its invalidated GET is held keeps confirmed tags and blocks stale edits", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.workTags.push(
      {
        id: "wtag_press",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "press",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtag_release",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "release",
        color: "moss",
        createdAt: AT,
      },
    );

    let holdNextArchivedGet = false;
    let releaseArchivedGet = () => {};
    const archivedGate = new Promise<void>((resolve) => {
      releaseArchivedGet = resolve;
    });

    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (
          holdNextArchivedGet &&
          parsed.pathname.endsWith("/issues") &&
          parsed.searchParams.get("includeArchived") === "true" &&
          (init?.method ?? "GET") === "GET"
        ) {
          holdNextArchivedGet = false;
          await archivedGate;
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Prime Archived cache first, then return to normal list.
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Archived" }).getAttribute("aria-checked")).toBe("true"),
    );
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Archived" }).getAttribute("aria-checked")).toBe("false"),
    );

    // Add tag `press` on #1 and wait for normal list to settle.
    await app.user.click(screen.getByRole("button", { name: "Tags of #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag press" }));
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === first.id)?.labels).toEqual(["print", "press"]),
    );

    // Re-open Archived while holding its invalidated GET -> `press` remains visible and writes stay locked until GET finishes.
    holdNextArchivedGet = true;
    await app.user.click(screen.getByRole("switch", { name: "Archived" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Archived" }).getAttribute("aria-checked")).toBe("true"),
    );
    expect(screen.getByText("press")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Tags of #1" }) === null).toBe(true);

    // Release Archived GET -> writes unlock and adding `release` keeps `press`.
    await act(async () => releaseArchivedGet());
    const tagsBtn = await screen.findByRole("button", { name: "Tags of #1" });
    await app.user.click(tagsBtn);
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag release" }));
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === first.id)?.labels).toEqual([
        "print",
        "press",
        "release",
      ]),
    );
  }, 15_000);

  test("S2d: in-flight priority PATCH never resurrects older confirmed labels over a fresher listIssues sync", async () => {
    const server = newServer();
    const { first } = seedCatalogueTasks(server);
    server.work.workTags.push(
      {
        id: "wtag_press",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "press",
        color: "cobalt",
        createdAt: AT,
      },
      {
        id: "wtag_release",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        name: "release",
        color: "moss",
        createdAt: AT,
      },
    );

    let releaseSecondPriority = () => {};
    const secondPriorityGate = new Promise<void>((resolve) => {
      releaseSecondPriority = resolve;
    });
    let holdNextHighPriority = false;
    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (parsed.pathname.endsWith(`/issues/${first.id}`) && init?.method === "PATCH") {
          const parsedBody =
            typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
          if (holdNextHighPriority && parsedBody.priority === "high") {
            holdNextHighPriority = false;
            await secondPriorityGate;
          }
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // 1. Change priority to Urgent and wait for listIssues to settle (stores confirmedIssues with ["print"]).
    const listBefore = server.calls.filter((c) => c.method === "listIssues").length;
    await pickOption(app, screen.getByRole("combobox", { name: "Priority of #1" }), "Urgent");
    await waitFor(() =>
      expect(server.calls.filter((c) => c.method === "listIssues").length).toBeGreaterThan(listBefore),
    );

    // 2. Another user adds `press` on the server; refresh listIssues and confirm `press` is visible.
    const serverIssue = server.work.issues.find((i) => i.id === first.id);
    if (!serverIssue) throw new Error("Expected first issue");
    serverIssue.labels = ["print", "press"];
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });
    await screen.findByText("press");

    // 3. Start a second priority PATCH (High) held in flight and refresh listIssues again: `press` MUST stay visible.
    holdNextHighPriority = true;
    await pickOption(app, screen.getByRole("combobox", { name: "Priority of #1" }), "High");
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listIssues"),
      });
    });
    expect(screen.getByText("press")).toBeDefined();

    // 4. Toggle `release` while High PATCH is still held, then release High PATCH -> all three labels persist.
    await app.user.click(screen.getByRole("button", { name: "Tags of #1" }));
    await app.user.click(await screen.findByRole("button", { name: "Toggle tag release" }));
    await act(async () => releaseSecondPriority());

    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === first.id)?.labels).toEqual([
        "print",
        "press",
        "release",
      ]),
    );
  }, 15_000);

  test("S3d: revoked 403/404 project stays hidden after leaving and returning to the route during a 503", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });

    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    // Remove Iris from the private project -> 404 hides project.
    server.work.projectMembers = server.work.projectMembers.filter(
      (m) => !(m.projectId === "prj_roadmap" && m.userId === "usr_iris"),
    );
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getProject"),
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { level: 1, name: "Q4 roadmap" }) === null).toBe(true),
    );

    // Navigate away to All issues, force 503 on getProject, and navigate back to prj_roadmap.
    await act(async () => {
      await app.runtime.router.navigate({ to: `${HOME}/issues` });
    });
    await screen.findByRole("heading", { level: 1, name: "Issues" });

    const callsBefore = server.calls.filter((c) => c.method === "listIssues").length;
    server.force("getProject", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      await app.runtime.router.navigate({ to: `${HOME}/projects/prj_roadmap` });
    });

    await waitFor(() => expect(screen.getByText("This project could not be loaded")).toBeDefined());
    expect(screen.queryByRole("heading", { level: 1, name: "Q4 roadmap" }) === null).toBe(true);
    expect(document.title).not.toContain("Q4 roadmap");
    expect(server.calls.filter((c) => c.method === "listIssues").length).toBe(callsBefore);
  }, 15_000);

  test("S3e: transient 503 on getProject disables Settings button and locks Save in an open Settings dialog while preserving drafts", async () => {
    const server = newServer();
    seedCatalogueTasks(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Open Settings and edit the project name draft.
    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const nameInput = await screen.findByLabelText(/Name/);
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Renamed during 503");

    // Force transient 503 on getProject revalidation -> Save changes becomes disabled while draft stays intact.
    server.force("getProject", { kind: "error", status: 503, code: "unavailable" }, 4);
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getProject"),
      });
    });

    const saveBtn = (await screen.findByRole("button", { name: "Save changes" })) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(true));
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe("Renamed during 503");
    expect(server.calls.filter((c) => c.method === "updateProject")).toHaveLength(0);

    // Closing Settings while 503 is active leaves the header Settings button disabled until Retry recovers.
    const closeBtn = screen.getAllByRole("button", { name: "Close" })[0];
    if (closeBtn === undefined) throw new Error("Expected Close button");
    await app.user.click(closeBtn);
    expect((screen.getByRole("button", { name: "Settings" }) as HTMLButtonElement).disabled).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Settings" }) as HTMLButtonElement).disabled).toBe(false),
    );
  }, 15_000);
});
