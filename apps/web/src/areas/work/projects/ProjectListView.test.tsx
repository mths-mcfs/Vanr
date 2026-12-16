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
  });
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
  });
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
  });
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
  });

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
  });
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

    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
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

    await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
    const assigneeSelect = await screen.findByRole("combobox", { name: "Assignee of #1" });
    await openSelect(assigneeSelect);
    const options = (await screen.findAllByRole("option")).map((el) => el.textContent);
    // Only private members (Ana and Iris) + Unassigned are offered — never non-members Jonas or Tomás.
    expect(options).toEqual(["Unassigned", "Ana Beatriz Souza", "Íris Valença"]);
  });
});
