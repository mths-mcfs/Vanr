import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { prefixKey } from "@vanr/client/react";
import { type App, chooseOption, newServer, renderApp } from "../../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const MY_WORK = `${HOME}/my-work`;
const AT = "2026-11-14T10:00:00.000Z";

function isoOffset(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function withSectors(sectors: { id: string; name: string }[]) {
  const server = newServer();
  const baseFetch = server.fetch.bind(server);
  const body = sectors.map((sector) => ({
    id: sector.id,
    archivedAt: null,
    budgetPerMonthUsd: null,
    createdAt: AT,
    description: "",
    executionProfile: {},
    name: sector.name,
    pausedAt: null,
    pausedReason: null,
    policy: {},
    slug: sector.id,
    status: "active",
    updatedAt: AT,
  }));
  server.fetch = (jar) => {
    const send = baseFetch(jar);
    return async (url, init) => {
      const response = await send(url, init);
      const parsed = new URL(url, "http://vanr.test");
      if (parsed.pathname.endsWith("/sectors") && response.ok) {
        return Response.json({ sectors: body });
      }
      return response;
    };
  };
  return server;
}

function seedMyWorkIssues(server: ReturnType<typeof newServer>, userId = "usr_ana") {
  const base = server.work.issues[0];
  if (base === undefined) throw new Error("Expected seeded issue");
  const globalTodoCol =
    server.work.columns.find((col) => col.workspaceId === "workspace_birchwood" && col.stage === "todo")
      ?.id ?? base.columnId;
  // Reassign existing seeded issues so we control the exact 4 buckets.
  for (const issue of server.work.issues) {
    issue.assignee = null;
  }
  const make = (
    id: string,
    number: number,
    title: string,
    extra: Partial<(typeof server.work.issues)[number]> = {},
  ): (typeof server.work.issues)[number] => ({
    ...base,
    id,
    workspaceId: "workspace_birchwood",
    number,
    title,
    description: "Task description",
    status: "todo",
    columnId: globalTodoCol,
    boardPosition: number * 100,
    priority: "medium",
    labels: [],
    assignee: { type: "person", id: userId },
    delegate: null,
    delegatedSectorId: null,
    delegation: null,
    criteria: [],
    dueDate: null,
    startDate: null,
    archivedAt: null,
    projectId: null,
    channelId: null,
    parent: null,
    subIssues: [],
    subtaskPosition: null,
    blockedBy: [],
    blocks: [],
    pullRequests: [],
    debates: [],
    fields: {},
    files: [],
    triage: null,
    session: null,
    createdBy: { type: "person", id: userId },
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  });

  server.work.issues.push(
    make("iss_mw_overdue", 41, "Pay press invoice", {
      dueDate: isoOffset(-2),
      priority: "urgent",
      projectId: "prj_catalogue",
      columnId: "col_prj_catalogue_todo",
    }),
    make("iss_mw_today", 42, "Proof cover bleed", {
      dueDate: isoOffset(0),
      priority: "high",
    }),
    make("iss_mw_upcoming", 43, "Book paper delivery", {
      dueDate: isoOffset(5),
      priority: "medium",
    }),
    make("iss_mw_nodate", 44, "Organize ink samples", {
      dueDate: null,
      priority: "low",
    }),
  );
}

describe("My Work (/my-work)", () => {
  test("groups assigned open tasks into Overdue, Today, Upcoming, and No date with badges and counts", async () => {
    const server = newServer();
    seedMyWorkIssues(server);

    await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });

    await screen.findByRole("heading", { level: 1, name: "My Work" });
    expect(document.title).toBe("My Work | Birchwood Labs | Vanr");

    // Passes the user's local YYYY-MM-DD today param to getMyWork.
    const myWorkCall = server.calls.find((call) => call.method === "getMyWork");
    expect(myWorkCall?.params.today).toBe(isoOffset(0));

    const overdue = await screen.findByRole("list", { name: /Overdue/ });
    expect(within(overdue).getByText("Pay press invoice")).toBeDefined();
    expect(within(overdue).getByText("Spring catalogue")).toBeDefined();

    const today = screen.getByRole("list", { name: /Today/ });
    expect(within(today).getByText("Proof cover bleed")).toBeDefined();

    const upcoming = screen.getByRole("list", { name: /Upcoming/ });
    expect(within(upcoming).getByText("Book paper delivery")).toBeDefined();

    const noDate = screen.getByRole("list", { name: /No date/ });
    expect(within(noDate).getByText("Organize ink samples")).toBeDefined();
  });

  test("shows a clean empty state when no open tasks are assigned to the user", async () => {
    const server = newServer();
    for (const issue of server.work.issues) issue.assignee = null;

    await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });

    expect(await screen.findByText("Nothing assigned to you")).toBeDefined();
  });

  test("completes both a project task with a custom done status and a workspace task in 1 click", async () => {
    const server = newServer();
    seedMyWorkIssues(server);
    // Give prj_catalogue a custom done status name and verify it resolves by stage === "done".
    const customDone = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_done");
    if (customDone !== undefined) customDone.name = "Shipped";

    const app = await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: /Overdue/ });

    // Complete project task #41 -> moves to col_prj_catalogue_done.
    await app.user.click(screen.getByRole("button", { name: "Complete #41 Pay press invoice" }));
    await waitFor(() => {
      const updated = server.work.issues.find((each) => each.id === "iss_mw_overdue");
      expect(updated?.columnId).toBe("col_prj_catalogue_done");
      expect(updated?.status).toBe("done");
    });
    await waitFor(() => expect(screen.queryByRole("list", { name: /Overdue/ }) === null).toBe(true));

    // Complete workspace task #42 -> moves to global done column.
    await app.user.click(screen.getByRole("button", { name: "Complete #42 Proof cover bleed" }));
    await waitFor(() => {
      const updated = server.work.issues.find((each) => each.id === "iss_mw_today");
      expect(updated?.status).toBe("done");
    });
    await waitFor(() => expect(screen.queryByRole("list", { name: /Today/ }) === null).toBe(true));
  });

  test("supports inline due date edit, inline priority edit, and opening TaskPeek", async () => {
    const server = newServer();
    seedMyWorkIssues(server);

    const app = await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: /No date/ });

    // Inline due date edit moves #44 from No date into Today.
    const dueInput = screen.getByLabelText("Due date for #44 Organize ink samples") as HTMLInputElement;
    fireEvent.change(dueInput, { target: { value: isoOffset(0) } });
    fireEvent.blur(dueInput);
    await waitFor(() => {
      expect(server.work.issues.find((each) => each.id === "iss_mw_nodate")?.dueDate).toBe(isoOffset(0));
    });
    await waitFor(() => {
      const todayList = screen.getByRole("list", { name: /Today/ });
      expect(within(todayList).getByText("Organize ink samples")).toBeDefined();
    });

    // Inline priority edit changes #43 from Normal to Urgent.
    const priorityCombo = screen.getByRole("combobox", {
      name: "Priority for #43 Book paper delivery",
    });
    expect(priorityCombo.textContent).toBe("Normal");
    await chooseOption(app, priorityCombo, "Urgent");
    await waitFor(() => {
      expect(server.work.issues.find((each) => each.id === "iss_mw_upcoming")?.priority).toBe("urgent");
    });

    // Clicking task opens shared TaskPeek.
    await app.user.click(screen.getByRole("button", { name: "Open #41 Pay press invoice" }));
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(await within(peek).findByRole("heading", { level: 2, name: "Pay press invoice" })).toBeDefined();
    expect(app.address()).toBe(`${MY_WORK}?task=41`);

    await app.user.click(within(peek).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Issue open on the side" }) === null).toBe(true),
    );
    expect(app.address()).toBe(MY_WORK);
  });

  test("shows error state with retry when getMyWork fails", async () => {
    const server = newServer();
    seedMyWorkIssues(server);
    server.force("getMyWork", { kind: "error", status: 500, code: "internal" }, 4);

    const app = await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
    expect(await screen.findByText("Your work could not be loaded")).toBeDefined();

    server.unforce("getMyWork");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: /Overdue/ })).toBeDefined();
  });

  test("S5: disables inline writes for private project viewers while keeping read-only TaskPeek, prioritizes refresh errors, and revalidates on 403", async () => {
    const server = newServer();
    seedMyWorkIssues(server, "usr_iris");
    const privIssue = server.work.issues.find((each) => each.id === "iss_mw_overdue");
    if (privIssue === undefined) throw new Error("Expected seeded overdue issue");
    privIssue.projectId = "prj_roadmap";
    privIssue.columnId = "col_prj_roadmap_todo";
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });

    const app = await renderApp({ path: MY_WORK, signedInAs: "usr_iris", server });
    const overdue = await screen.findByRole("list", { name: /Overdue/ });
    expect(within(overdue).getByText("Pay press invoice")).toBeDefined();

    // Viewer cannot complete, edit due date, or edit priority on the private project task.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Complete #41 Pay press invoice" }).hasAttribute("disabled"),
      ).toBe(true);
      expect(screen.getByLabelText("Due date for #41 Pay press invoice").hasAttribute("disabled")).toBe(true);
      expect(
        screen.getByRole("combobox", { name: "Priority for #41 Pay press invoice" }).hasAttribute("disabled"),
      ).toBe(true);
    });

    // Clicking still opens shared TaskPeek in read-only mode.
    await app.user.click(screen.getByRole("button", { name: "Open #41 Pay press invoice" }));
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(await within(peek).findByRole("heading", { level: 2, name: "Pay press invoice" })).toBeDefined();
    await app.user.click(within(peek).getByRole("button", { name: "Close" }));

    // Upgrade to editor so controls enable, then silently downgrade on server so write fails with 403.
    const membership = server.work.projectMembers.find(
      (m) => m.projectId === "prj_roadmap" && m.userId === "usr_iris",
    );
    if (membership !== undefined) membership.role = "editor";
    await act(async () => {
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Complete #41 Pay press invoice" }).hasAttribute("disabled"),
      ).toBe(false);
    });

    if (membership !== undefined) membership.role = "viewer";
    const memberCallsBefore = server.calls.filter((call) => call.method === "listProjectMembers").length;
    await app.user.click(screen.getByRole("button", { name: "Complete #41 Pay press invoice" }));

    // After 403, MyWork invalidates permissions & rows and disables controls again.
    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBeGreaterThan(
        memberCallsBefore,
      );
      expect(
        screen.getByRole("button", { name: "Complete #41 Pay press invoice" }).hasAttribute("disabled"),
      ).toBe(true);
    });

    // A refresh error (e.g. 403/500) must take precedence over stale cached rows.
    server.force("getMyWork", { kind: "error", status: 403, code: "forbidden" }, 4);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getMyWork"),
      });
    });
    expect(await screen.findByText("Your work could not be loaded")).toBeDefined();
    expect(screen.queryByText("Pay press invoice") === null).toBe(true);
  });

  test("S7: advances local today and refetches buckets when focus resumes after midnight", async () => {
    const server = newServer();
    seedMyWorkIssues(server);
    const tomorrow = isoOffset(1);
    const RealDate = Date;

    await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: /Today/ });

    // Simulate clock advancing across local midnight to tomorrow, then resuming tab focus.
    const tomorrowNoon = new RealDate(`${tomorrow}T12:00:00`);
    class ShiftedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(tomorrowNoon.getTime());
        else super(...(args as [number]));
      }
      static override now() {
        return tomorrowNoon.getTime();
      }
    }
    globalThis.Date = ShiftedDate as unknown as DateConstructor;
    try {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(
          server.calls.some((call) => call.method === "getMyWork" && call.params.today === tomorrow),
        ).toBe(true);
      });
      // Task #42 (due yesterday relative to tomorrow) moves from Today into Overdue.
      await waitFor(() => {
        const overdue = screen.getByRole("list", { name: /Overdue/ });
        expect(within(overdue).getByText("Proof cover bleed")).toBeDefined();
      });
    } finally {
      globalThis.Date = RealDate;
    }
  });
});

describe("TemplatesDialog flows and D7 permissions", () => {
  async function openTemplatesMenu(app: App, itemName: string) {
    await app.user.click(await screen.findByRole("button", { name: "Templates" }));
    await app.user.click(await screen.findByRole("menuitem", { name: itemName }));
  }

  test("saves a project as template from ProjectShell with customized statuses and tasks", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const first = server.work.issues.find((each) => each.number === 1);
    if (first !== undefined) {
      first.projectId = "prj_catalogue";
      first.columnId = "col_prj_catalogue_todo";
    }

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await openTemplatesMenu(app, "Save project as template");
    const dialog = await screen.findByRole("dialog", { name: "Save project as template" });

    const nameInput = within(dialog).getByRole("textbox", { name: /Template name/ }) as HTMLInputElement;
    expect(nameInput.value).toBe("Spring catalogue");
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Catalogue blueprint");

    // Customize the first status name before saving.
    const status1 = within(dialog).getByRole("textbox", { name: "Template status 1" });
    await app.user.clear(status1);
    await app.user.type(status1, "Intake");

    await app.user.click(within(dialog).getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const saved = server.work.workTemplates.find((tpl) => tpl.name === "Catalogue blueprint");
    expect(saved).toBeDefined();
    expect(saved?.kind).toBe("project");
    expect(saved?.projectId).toBeNull();
    expect(saved?.payload.statuses?.[0]?.name).toBe("Intake");
    expect(saved?.payload.tasks?.some((task) => task.title === "Reprint the spring catalogue")).toBe(true);
  });

  test("saves a task as template from Issue.tsx capturing description, priority, labels, subtasks, and checklists", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_todo";
    issue.priority = "high";
    issue.labels = ["print", "urgent"];
    server.work.checklists.push({
      id: "ichk_1",
      workspaceId: "workspace_birchwood",
      issueId: issue.id,
      title: "Pre-press checks",
      position: 0,
      items: [
        {
          id: "ichki_1",
          checklistId: "ichk_1",
          title: "Check bleed margins",
          done: false,
          assigneeId: null,
          dueDate: null,
          position: 0,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      createdAt: AT,
      updatedAt: AT,
    });

    const app = await renderApp({ path: `${HOME}/issues/1`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // Create a real subtask through the issue page so FakeWork tracks its parent relation.
    await app.user.type(screen.getByRole("textbox", { name: "New subtask title" }), "Verify color proof");
    await app.user.click(screen.getByRole("button", { name: "Add a sub-issue" }));
    await screen.findByRole("link", { name: /Verify color proof/ });

    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Save as template" }));

    const dialog = await screen.findByRole("dialog", { name: "Save as template" });
    const tplName = within(dialog).getByRole("textbox", { name: /Template name/ });
    await app.user.clear(tplName);
    await app.user.type(tplName, "Catalogue reprint");

    await app.user.click(within(dialog).getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const saved = server.work.workTemplates.find((tpl) => tpl.name === "Catalogue reprint");
    expect(saved).toBeDefined();
    expect(saved?.kind).toBe("task");
    expect(saved?.projectId).toBe("prj_catalogue");
    expect(saved?.payload.task?.priority).toBe("high");
    expect(saved?.payload.task?.labels).toEqual(["print", "urgent"]);
    expect(saved?.payload.task?.subtasks).toEqual([{ title: "Verify color proof" }]);
    expect(saved?.payload.task?.checklists).toEqual([
      { title: "Pre-press checks", items: ["Check bleed margins"] },
    ]);
  });

  test("creates a project from a template via NewProjectDialog respecting D1 sector/visibility and navigates to it", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const app = await renderApp({ path: `${HOME}/issues`, signedInAs: "usr_ana", server });

    const sidebar = await screen.findByRole("complementary", { name: "Workspace sidebar" });
    await app.user.click(within(sidebar).getByRole("button", { name: "New project" }));
    const newDialog = await screen.findByRole("dialog", { name: "New project" });
    await app.user.click(within(newDialog).getByRole("button", { name: "Use a template" }));

    const gallery = await screen.findByRole("dialog", { name: "Project templates" });
    expect(await within(gallery).findByText("Product launch")).toBeDefined();
    await app.user.click(within(gallery).getByRole("button", { name: "Use" }));

    const applyDialog = await screen.findByRole("dialog", { name: "Product launch" });
    const nameField = within(applyDialog).getByRole("textbox", { name: /Name/ });
    await app.user.clear(nameField);
    await app.user.type(nameField, "Autumn launch");
    await chooseOption(app, within(applyDialog).getByRole("combobox", { name: "Sector" }), "Print room");
    expect(within(applyDialog).getByRole("combobox", { name: "Visibility" }).textContent).toBe("Sector");

    await app.user.click(within(applyDialog).getByRole("button", { name: "Create project from template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    await screen.findByRole("heading", { level: 1, name: "Autumn launch" });
    const created = server.work.projects.find((each) => each.name === "Autumn launch");
    expect(created).toBeDefined();
    expect(created?.sectorId).toBe("sec_print");
    expect(created?.visibility).toBe("sector");
    expect(app.address()).toBe(`${HOME}/projects/${created?.id}`);
    expect(await screen.findByRole("button", { name: /Confirm launch scope/ })).toBeDefined();
  });

  test("applies a task template inside ProjectShell creating root task, subtasks, and checklists", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await openTemplatesMenu(app, "New task from template");
    const gallery = await screen.findByRole("dialog", { name: "Task templates" });
    expect(await within(gallery).findByText("Bug triage")).toBeDefined();
    await app.user.click(within(gallery).getByRole("button", { name: "Use" }));

    const applyDialog = await screen.findByRole("dialog", { name: "Bug triage" });
    const titleInput = within(applyDialog).getByRole("textbox", { name: /Task title/ });
    await app.user.clear(titleInput);
    await app.user.type(titleInput, "Fix ink smudge");
    await chooseOption(
      app,
      within(applyDialog).getByRole("combobox", { name: "Initial status" }),
      "In progress",
    );

    await app.user.click(within(applyDialog).getByRole("button", { name: "Create task from template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const created = server.work.issues.find((each) => each.title === "Fix ink smudge");
    expect(created).toBeDefined();
    expect(created?.projectId).toBe("prj_catalogue");
    expect(created?.columnId).toBe("col_prj_catalogue_in_progress");
    expect(server.work.checklists.some((cl) => cl.issueId === created?.id)).toBe(true);
    expect(await screen.findByRole("button", { name: /Fix ink smudge/ })).toBeDefined();
  });

  test("enforces D7 template edit/delete permissions fail-closed for members vs admins and managers", async () => {
    const server = newServer();
    server.work.workTemplates.push({
      id: "wtpl_catalogue_task",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      kind: "task",
      name: "Catalogue check",
      description: "Project-scoped template",
      payload: { task: { title: "Check print proof" } },
      createdBy: "usr_ana",
      createdAt: AT,
      updatedAt: AT,
    });

    // Regular member Iris (not admin, not creator of prj_catalogue, not sector lead):
    // sees NO edit or delete controls on global or project templates.
    const memberApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(memberApp, "New task from template");
    const memberGallery = await screen.findByRole("dialog", { name: "Task templates" });
    expect(await within(memberGallery).findByText("Bug triage")).toBeDefined();
    expect(within(memberGallery).getByText("Catalogue check")).toBeDefined();
    expect(within(memberGallery).queryByRole("button", { name: "Delete Bug triage" }) === null).toBe(true);
    expect(within(memberGallery).queryByRole("button", { name: "Delete Catalogue check" }) === null).toBe(
      true,
    );
    expect(within(memberGallery).queryByRole("button", { name: "Edit Bug triage" }) === null).toBe(true);
    memberApp.unmount();

    // Private project viewer Iris: cannot see "New task from template" or "Save project as template".
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });
    const viewerApp = await renderApp({
      path: `${HOME}/projects/prj_roadmap`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await viewerApp.user.click(screen.getByRole("button", { name: "Templates" }));
    expect(screen.queryByRole("menuitem", { name: "New task from template" }) === null).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Save project as template" }) === null).toBe(true);
    viewerApp.unmount();

    // Workspace admin Ana: can rename (updateWorkTemplate) and delete (deleteWorkTemplate) templates.
    const adminApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(adminApp, "New task from template");
    const adminGallery = await screen.findByRole("dialog", { name: "Task templates" });

    // Edit project template name.
    await adminApp.user.click(
      await within(adminGallery).findByRole("button", { name: "Edit Catalogue check" }),
    );
    const editName = within(adminGallery).getByRole("textbox", { name: "Template name" });
    await adminApp.user.clear(editName);
    await adminApp.user.type(editName, "Catalogue QA");
    await adminApp.user.click(within(adminGallery).getByRole("button", { name: "Save" }));
    expect(await within(adminGallery).findByText("Catalogue QA")).toBeDefined();

    // Delete global template (allowed for admin).
    await adminApp.user.click(within(adminGallery).getByRole("button", { name: "Delete Bug triage" }));
    await waitFor(() => expect(within(adminGallery).queryByText("Bug triage") === null).toBe(true));
    expect(server.work.workTemplates.some((tpl) => tpl.id === "wtpl_bug_triage")).toBe(false);
  });

  test("S1: blocks private viewer from saving tasks as template and closes save dialog on mid-dialog role downgrade without widening scope", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected issue #1");
    issue.projectId = "prj_roadmap";
    issue.columnId = "col_prj_roadmap_todo";
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });

    // Viewer on private project issue does not see "Save as template".
    const viewerIssue = await renderApp({ path: `${HOME}/issues/1`, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await viewerIssue.user.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Save as template" }) === null).toBe(true);
    viewerIssue.unmount();

    // Editor opens "Save project as template" with project scope, then is downgraded to viewer mid-dialog.
    const membership = server.work.projectMembers.find(
      (m) => m.projectId === "prj_roadmap" && m.userId === "usr_iris",
    );
    if (membership !== undefined) membership.role = "editor";
    const editorApp = await renderApp({
      path: `${HOME}/projects/prj_roadmap`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await openTemplatesMenu(editorApp, "Save project as template");
    const saveDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    await chooseOption(
      editorApp,
      within(saveDialog).getByRole("combobox", { name: "Scope" }),
      "This project",
    );

    // Downgrade to viewer while dialog is open -> dialog closes automatically, zero templates created.
    const countBefore = server.work.workTemplates.length;
    if (membership !== undefined) membership.role = "viewer";
    await act(async () => {
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(server.work.workTemplates.length).toBe(countBefore);
  });

  test("S2: live D7 permissions close open inline editors on manager->editor downgrade and close dialog on manager->viewer", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "manager",
      createdAt: AT,
    });
    server.work.workTemplates.push({
      id: "wtpl_roadmap_task",
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      kind: "task",
      name: "Roadmap review",
      description: "Private project template",
      payload: { task: { title: "Review Q4 goals" } },
      createdBy: "usr_iris",
      createdAt: AT,
      updatedAt: AT,
    });

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await openTemplatesMenu(app, "New task from template");
    const gallery = await screen.findByRole("dialog", { name: "Task templates" });

    // Open inline edit form while Iris is manager.
    await app.user.click(await within(gallery).findByRole("button", { name: "Edit Roadmap review" }));
    expect(within(gallery).getByRole("textbox", { name: "Template name" })).toBeDefined();

    // Downgrade manager -> editor while dialog is open: inline edit closes and D7 buttons disappear.
    const membership = server.work.projectMembers.find(
      (m) => m.projectId === "prj_roadmap" && m.userId === "usr_iris",
    );
    if (membership !== undefined) membership.role = "editor";
    await act(async () => {
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });
    await waitFor(() => {
      expect(within(gallery).queryByRole("textbox", { name: "Template name" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Edit Roadmap review" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Delete Roadmap review" }) === null).toBe(true);
    });

    // Downgrade editor -> viewer: apply-task dialog closes automatically.
    if (membership !== undefined) membership.role = "viewer";
    await act(async () => {
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("S3: round-trips project task checklists on save->apply and blocks single-task save on checklist load error with Retry", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_todo";
    server.work.checklists.push({
      id: "ichk_proj_1",
      workspaceId: "workspace_birchwood",
      issueId: issue.id,
      title: "Launch gate",
      position: 0,
      items: [
        {
          id: "ichki_proj_1",
          checklistId: "ichk_proj_1",
          title: "Approve final proof",
          done: false,
          assigneeId: null,
          dueDate: null,
          position: 0,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      createdAt: AT,
      updatedAt: AT,
    });

    // Part A: save project as template and apply it -> checklist survives round-trip.
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(app, "Save project as template");
    const saveDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    const nameInput = within(saveDialog).getByRole("textbox", { name: /Template name/ });
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Catalogue with checklists");
    await waitFor(() =>
      expect(within(saveDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    await app.user.click(within(saveDialog).getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const savedTpl = server.work.workTemplates.find((tpl) => tpl.name === "Catalogue with checklists");
    expect(savedTpl?.payload.tasks?.[0]?.checklists).toEqual([
      { title: "Launch gate", items: ["Approve final proof"] },
    ]);

    // Apply the saved project template and confirm the new project's task gets the checklist!
    await openTemplatesMenu(app, "New project from template");
    const gallery = await screen.findByRole("dialog", { name: "Project templates" });
    const card = (await within(gallery).findByText("Catalogue with checklists")).closest("li");
    if (card === null) throw new Error("Expected template card");
    await app.user.click(within(card).getByRole("button", { name: "Use" }));
    const applyDialog = await screen.findByRole("dialog", { name: "Catalogue with checklists" });
    await app.user.click(within(applyDialog).getByRole("button", { name: "Create project from template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const createdProj = server.work.projects.find((p) => p.name === "Catalogue with checklists");
    const createdTask = server.work.issues.find(
      (i) => i.projectId === createdProj?.id && i.title === "Reprint the spring catalogue",
    );
    expect(createdTask).toBeDefined();
    const createdChecklist = server.work.checklists.find((cl) => cl.issueId === createdTask?.id);
    expect(createdChecklist?.title).toBe("Launch gate");
    expect(createdChecklist?.items.map((item) => item.title)).toEqual(["Approve final proof"]);
    app.unmount();

    // Part B: single-task save blocks on checklist fetch error and recovers on Retry.
    server.force("listIssueChecklists", { kind: "error", status: 500, code: "internal" }, 8);
    const issueApp = await renderApp({ path: `${HOME}/issues/1`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await issueApp.user.click(screen.getByRole("button", { name: "More" }));
    await issueApp.user.click(await screen.findByRole("menuitem", { name: "Save as template" }));

    const taskDialog = await screen.findByRole("dialog", { name: "Save as template" });
    expect(await within(taskDialog).findByText("The checklists could not be loaded")).toBeDefined();
    expect(within(taskDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
      true,
    );

    server.unforce("listIssueChecklists");
    await issueApp.user.click(within(taskDialog).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(taskDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    const tplName = within(taskDialog).getByRole("textbox", { name: /Template name/ });
    await issueApp.user.clear(tplName);
    await issueApp.user.type(tplName, "Recovered task template");
    await issueApp.user.click(within(taskDialog).getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    const recovered = server.work.workTemplates.find((tpl) => tpl.name === "Recovered task template");
    expect(recovered?.payload.task?.checklists).toEqual([
      { title: "Launch gate", items: ["Approve final proof"] },
    ]);
  });

  test("S4 & S6: fetches full project tasks ignoring ?q= filter, blocks saving over 50 tasks, and rejects duplicate normalized status names", async () => {
    const server = newServer();
    const base = server.work.issues[0];
    if (base === undefined) throw new Error("Expected base issue");
    base.projectId = "prj_catalogue";
    base.columnId = "col_prj_catalogue_todo";

    // Open ProjectShell with an unmatched ?q= filter -> Save project as template must still find task #1.
    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?q=nomatchxyz`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(app, "Save project as template");
    const dialog = await screen.findByRole("dialog", { name: "Save project as template" });
    expect(await within(dialog).findByText("Include current tasks (1)")).toBeDefined();

    // S6: duplicate normalized status name ("  to do  " matching "To do") disables Save template.
    const doneStatusInput = within(dialog).getByRole("textbox", { name: "Template status 4" });
    await app.user.clear(doneStatusInput);
    await app.user.type(doneStatusInput, "  to do  ");
    expect(
      within(dialog).getByText(
        "Status names must be unique (ignoring uppercase/lowercase) so tasks map back to the right stage.",
      ),
    ).toBeDefined();
    expect(doneStatusInput.getAttribute("aria-invalid")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(true);
    app.unmount();

    // S4: > 50 root tasks blocks saving while "Include current tasks" is checked (no silent drop).
    for (let idx = 0; idx < 51; idx += 1) {
      server.work.issues.push({
        ...base,
        id: `iss_overflow_${idx}`,
        number: 500 + idx,
        title: `Overflow task ${idx}`,
        projectId: "prj_catalogue",
        columnId: "col_prj_catalogue_todo",
        parent: null,
        subIssues: [],
        archivedAt: null,
      });
    }
    const overflowApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(overflowApp, "Save project as template");
    const overflowDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    expect(await within(overflowDialog).findByText(/exceeds the template limit/)).toBeDefined();
    expect(
      within(overflowDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
    ).toBe(true);

    // Unchecking "Include current tasks" allows saving only the project structure.
    await overflowApp.user.click(
      within(overflowDialog).getByRole("checkbox", { name: /Include current tasks/ }),
    );
    await waitFor(() =>
      expect(
        within(overflowDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
      ).toBe(false),
    );
  });

  test("S1 (Round 2): live session + getIssueBySeq guards block save-project and save-task during revalidation or errors even for cached admin", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_todo";

    // Part A: cached admin on ProjectShell — getMe 500 closes Save project as template and hides menu entries.
    const projectApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(projectApp, "Save project as template");
    const saveProjectDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    await waitFor(() =>
      expect(
        within(saveProjectDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
      ).toBe(false),
    );

    server.force("getMe", { kind: "error", status: 500, code: "internal" }, 8);
    await act(async () => {
      await projectApp.runtime.queryClient.invalidateQueries({
        queryKey: projectApp.runtime.session.options.queryKey,
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    // Templates menu hides write actions while getMe is errored even though admin was previously cached.
    await projectApp.user.click(screen.getByRole("button", { name: "Templates" }));
    expect(screen.queryByRole("menuitem", { name: "Save project as template" }) === null).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "New task from template" }) === null).toBe(true);
    server.unforce("getMe");
    projectApp.unmount();

    // Part B: Issue.tsx — getIssueBySeq in-flight disables Save template; 403 over cached issue closes dialog and discards source.
    const issueApp = await renderApp({ path: `${HOME}/issues/1`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await issueApp.user.click(screen.getByRole("button", { name: "More" }));
    await issueApp.user.click(await screen.findByRole("menuitem", { name: "Save as template" }));
    const saveTaskDialog = await screen.findByRole("dialog", { name: "Save as template" });
    await waitFor(() =>
      expect(
        within(saveTaskDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
      ).toBe(false),
    );

    const heldIssue = server.hold("getIssueBySeq");
    const issueKey = prefixKey(issueApp.runtime.api.client, {
      method: "getIssueBySeq",
      args: { workspaceId: "workspace_birchwood", issueSeq: "1" },
    });
    void issueApp.runtime.queryClient.invalidateQueries({ queryKey: issueKey });
    await waitFor(() =>
      expect(
        within(saveTaskDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
      ).toBe(true),
    );

    heldIssue.release();
    await waitFor(() =>
      expect(
        within(saveTaskDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled"),
      ).toBe(false),
    );

    // Returning 403 on getIssueBySeq discards the cached source issue and closes the dialog.
    server.force("getIssueBySeq", { kind: "error", status: 403, code: "forbidden" }, 4);
    await act(async () => {
      await issueApp.runtime.queryClient.invalidateQueries({ queryKey: issueKey });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(await screen.findByText("This issue isn't here")).toBeDefined();
    server.unforce("getIssueBySeq");
  });

  test("S2 (Round 2): live session closes open inline editors and hides D7 controls for both global and project templates during getMe pending/500", async () => {
    const server = newServer();
    server.work.workTemplates.push(
      {
        id: "wtpl_global_project",
        workspaceId: "workspace_birchwood",
        projectId: null,
        kind: "project",
        name: "Global launch",
        description: "Workspace-wide project template",
        payload: { color: "cobalt", defaultView: "list" },
        createdBy: "usr_ana",
        createdAt: AT,
        updatedAt: AT,
      },
      {
        id: "wtpl_catalogue_project",
        workspaceId: "workspace_birchwood",
        projectId: "prj_catalogue",
        kind: "project",
        name: "Catalogue copy",
        description: "Project-scoped template",
        payload: { color: "moss", defaultView: "board" },
        createdBy: "usr_ana",
        createdAt: AT,
        updatedAt: AT,
      },
    );

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(app, "New project from template");
    const gallery = await screen.findByRole("dialog", { name: "Project templates" });

    // Admin sees Edit/Delete on BOTH global and project templates and opens inline editor on global template.
    await within(gallery).findByRole("button", { name: "Edit Global launch" });
    await within(gallery).findByRole("button", { name: "Edit Catalogue copy" });
    await app.user.click(within(gallery).getByRole("button", { name: "Edit Global launch" }));
    expect(within(gallery).getByRole("textbox", { name: "Template name" })).toBeDefined();

    // Hold getMe in flight: inline editor closes and D7 Edit/Delete vanish for BOTH global & project templates.
    const heldMe = server.hold("getMe");
    void app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
    await waitFor(() => {
      expect(within(gallery).queryByRole("textbox", { name: "Template name" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Edit Global launch" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Delete Global launch" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Edit Catalogue copy" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Delete Catalogue copy" }) === null).toBe(true);
    });

    heldMe.release();
    await within(gallery).findByRole("button", { name: "Edit Global launch" });
    await app.user.click(within(gallery).getByRole("button", { name: "Edit Global launch" }));
    expect(within(gallery).getByRole("textbox", { name: "Template name" })).toBeDefined();

    // Force getMe 500: inline editor closes and D7 controls stay hidden for both global & project templates.
    server.force("getMe", { kind: "error", status: 500, code: "internal" }, 8);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
    });
    await waitFor(() => {
      expect(within(gallery).queryByRole("textbox", { name: "Template name" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Edit Global launch" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Delete Global launch" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Edit Catalogue copy" }) === null).toBe(true);
      expect(within(gallery).queryByRole("button", { name: "Delete Catalogue copy" }) === null).toBe(true);
    });
    server.unforce("getMe");
  });

  test("S4 (Round 2): blocks project template save on listIssues error and depth > 1 nested subtasks", async () => {
    // Part A: listIssues 500 must NOT unlock Save template until the user explicitly unchecks including tasks.
    const errServer = newServer();
    errServer.force("listIssues", { kind: "error", status: 500, code: "internal" }, 12);
    const errApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server: errServer,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(errApp, "Save project as template");
    const errDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    expect(await within(errDialog).findByText("The project's tasks could not be loaded")).toBeDefined();
    expect(within(errDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
      true,
    );

    // Explicitly unchecking "Include current tasks" unlocks structure-only save.
    await errApp.user.click(within(errDialog).getByRole("checkbox", { name: "Include current tasks" }));
    await waitFor(() =>
      expect(within(errDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    errServer.unforce("listIssues");
    errApp.unmount();

    // Part B: depth > 1 nested subtasks (A -> B -> C) block saving with clear alert until explicitly unchecked.
    const deepServer = newServer();
    const seed = deepServer.work.issues[0];
    if (seed === undefined) throw new Error("Expected seeded issue");
    deepServer.work.issues.length = 0;
    deepServer.work.issues.push(
      {
        ...seed,
        id: "iss_deep_a",
        number: 701,
        title: "Root A",
        projectId: "prj_catalogue",
        columnId: "col_prj_catalogue_todo",
        parent: null,
        subIssues: [{ id: "iss_deep_b", number: 702, title: "Child B", status: "todo" }],
        archivedAt: null,
      },
      {
        ...seed,
        id: "iss_deep_b",
        number: 702,
        title: "Child B",
        projectId: "prj_catalogue",
        columnId: "col_prj_catalogue_todo",
        parent: { id: "iss_deep_a", number: 701, title: "Root A" },
        subIssues: [{ id: "iss_deep_c", number: 703, title: "Grandchild C", status: "todo" }],
        archivedAt: null,
      },
      {
        ...seed,
        id: "iss_deep_c",
        number: 703,
        title: "Grandchild C",
        projectId: "prj_catalogue",
        columnId: "col_prj_catalogue_todo",
        parent: { id: "iss_deep_b", number: 702, title: "Child B" },
        subIssues: [],
        archivedAt: null,
      },
    );
    deepServer.work.extras.parents.set("iss_deep_b", "iss_deep_a");
    deepServer.work.extras.parents.set("iss_deep_c", "iss_deep_b");

    const deepApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue`,
      signedInAs: "usr_ana",
      server: deepServer,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(deepApp, "Save project as template");
    const deepDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    expect(await within(deepDialog).findByText(/nested subtasks deeper than one level/)).toBeDefined();
    expect(within(deepDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
      true,
    );
    await deepApp.user.click(within(deepDialog).getByRole("checkbox", { name: /Include current tasks/ }));
    await waitFor(() =>
      expect(within(deepDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  });

  test("S4 (Round 2): blocks project template save when 2,000-record pagination scan is truncated", async () => {
    const capServer = newServer();
    const templateIssue = capServer.work.issues[0];
    if (templateIssue === undefined) throw new Error("Expected seeded issue");
    capServer.work.issues.length = 0;
    for (let idx = 0; idx < 2_001; idx += 1) {
      capServer.work.issues.push({
        ...templateIssue,
        id: `iss_cap_${idx}`,
        number: 10_000 + idx,
        title: `Cap task ${idx}`,
        projectId: "prj_catalogue",
        columnId: "col_prj_catalogue_todo",
        boardPosition: idx,
        parent: null,
        subIssues: [],
        archivedAt: null,
      });
    }

    const capApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue?q=nomatchxyz`,
      signedInAs: "usr_ana",
      server: capServer,
    });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    await openTemplatesMenu(capApp, "Save project as template");
    const capDialog = await screen.findByRole("dialog", { name: "Save project as template" });
    expect(await within(capDialog).findByText(/more than 2,?000 tasks/)).toBeDefined();
    expect(within(capDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
      true,
    );
    await capApp.user.click(within(capDialog).getByRole("checkbox", { name: "Include current tasks" }));
    await waitFor(() =>
      expect(within(capDialog).getByRole("button", { name: "Save template" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  }, 15_000);

  test("S5 (Round 2): MyWork requires live session even for cached admin and invalidates getMe on 403 write denial", async () => {
    const server = newServer();
    seedMyWorkIssues(server, "usr_ana");

    const app = await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "My Work" });

    const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
    const dueInput = screen.getByLabelText("Due date for #41 Pay press invoice");
    const prioritySelect = screen.getByRole("combobox", { name: "Priority for #41 Pay press invoice" });
    await waitFor(() => {
      expect(completeBtn.hasAttribute("disabled")).toBe(false);
      expect(dueInput.hasAttribute("disabled")).toBe(false);
      expect(prioritySelect.hasAttribute("disabled")).toBe(false);
    });

    // Hold getMe in flight: cached admin MUST lose inline write controls while session is revalidating.
    const heldMe = server.hold("getMe");
    void app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
    await waitFor(() => {
      expect(completeBtn.hasAttribute("disabled")).toBe(true);
      expect(dueInput.hasAttribute("disabled")).toBe(true);
      expect(prioritySelect.hasAttribute("disabled")).toBe(true);
    });
    heldMe.release();
    await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

    // getMe 500 error also keeps inline write controls disabled for cached admin.
    server.force("getMe", { kind: "error", status: 500, code: "internal" }, 8);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
    });
    await waitFor(() => {
      expect(completeBtn.hasAttribute("disabled")).toBe(true);
      expect(dueInput.hasAttribute("disabled")).toBe(true);
      expect(prioritySelect.hasAttribute("disabled")).toBe(true);
    });

    server.unforce("getMe");
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
    });
    await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

    // Denied 403 write invalidates getMe (session query) alongside getMyWork and project permissions.
    const getMeCallsBefore = server.calls.filter((call) => call.method === "getMe").length;
    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 1);
    await app.user.click(completeBtn);
    await waitFor(() => {
      expect(server.calls.filter((call) => call.method === "getMe").length).toBeGreaterThan(getMeCallsBefore);
    });
  });

  test("S5 (Round 3): completeTask aborts without calling updateIssue if getMe starts revalidating or fails 500 while awaiting statuses", async () => {
    for (const mode of ["pending", "error"] as const) {
      const server = newServer();
      seedMyWorkIssues(server, "usr_ana");

      // Hold listProjects so project statuses are not in cache, and hold listProjectStatuses.
      const heldProjects = server.hold("listProjects");
      const heldStatuses = server.hold("listProjectStatuses");

      const app = await renderApp({ path: MY_WORK, signedInAs: "usr_ana", server });
      await screen.findByRole("heading", { level: 1, name: "My Work" });

      const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
      const otherBtn = await screen.findByRole("button", { name: "Complete #42 Proof cover bleed" });
      await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

      // Click Complete while session is live -> awaits listProjectStatuses.
      await app.user.click(completeBtn);
      await waitFor(() =>
        expect(server.calls.some((call) => call.method === "listProjectStatuses")).toBe(true),
      );

      // Invalidate session while status fetch is in flight.
      let heldMe: ReturnType<typeof server.hold> | undefined;
      if (mode === "pending") {
        heldMe = server.hold("getMe");
        void app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
      } else {
        server.force("getMe", { kind: "error", status: 500, code: "internal" }, 8);
        await act(async () => {
          await app.runtime.queryClient.invalidateQueries({
            queryKey: app.runtime.session.options.queryKey,
          });
        });
      }

      // Other row controls are disabled; now release listProjectStatuses and verify ZERO updateIssue calls.
      await waitFor(() => expect(otherBtn.hasAttribute("disabled")).toBe(true));
      heldStatuses.release();
      await waitFor(() => expect(completeBtn.getAttribute("aria-busy")).not.toBe("true"));
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);

      heldMe?.release();
      heldProjects.release();
      server.unforce("getMe");
      app.unmount();
    }
  }, 15_000);

  test("S5 (Round 4): completeTask recomputes access directly from QueryClient cache on role downgrade, private detail, and viewer membership without waiting for re-render", async () => {
    // Case 1: admin demoted to member (viewer on private project) while listProjectStatuses is held -> release immediately without waiting for UI re-render.
    {
      const server = newServer();
      seedMyWorkIssues(server, "usr_jonas");
      const overdue = server.work.issues.find((i) => i.id === "iss_mw_overdue");
      if (overdue) {
        overdue.projectId = "prj_roadmap";
        overdue.columnId = "col_prj_roadmap_todo";
      }
      server.work.projectMembers = server.work.projectMembers.filter(
        (m) => !(m.projectId === "prj_roadmap" && m.userId === "usr_jonas"),
      );
      server.work.projectMembers.push({
        workspaceId: "workspace_birchwood",
        projectId: "prj_roadmap",
        userId: "usr_jonas",
        role: "viewer",
        createdAt: AT,
      });

      const heldProjects = server.hold("listProjects");
      const heldStatuses = server.hold("listProjectStatuses");

      const app = await renderApp({ path: MY_WORK, signedInAs: "usr_jonas", server });
      await screen.findByRole("heading", { level: 1, name: "My Work" });
      const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
      await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

      await app.user.click(completeBtn);
      await waitFor(() =>
        expect(server.calls.some((call) => call.method === "listProjectStatuses")).toBe(true),
      );

      // Demote usr_jonas from admin -> member and settle getMe in QueryClient cache, then immediately release statuses (no waitFor render).
      const jonasMember = server.state.members.find(
        (m) => m.workspaceId === "workspace_birchwood" && m.userId === "usr_jonas",
      );
      if (!jonasMember) throw new Error("Expected usr_jonas workspace membership");
      jonasMember.role = "member";
      await app.runtime.queryClient.invalidateQueries({ queryKey: app.runtime.session.options.queryKey });
      heldStatuses.release();

      await waitFor(() => expect(completeBtn.getAttribute("aria-busy")).not.toBe("true"));
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
      heldProjects.release();
      app.unmount();
    }

    // Case 3: private project editor demoted to viewer in listProjectMembers while listProjectStatuses is held -> release immediately without waiting for re-render.
    {
      const server = newServer();
      seedMyWorkIssues(server, "usr_iris");
      const overdue = server.work.issues.find((i) => i.id === "iss_mw_overdue");
      if (overdue) {
        overdue.projectId = "prj_roadmap";
        overdue.columnId = "col_prj_roadmap_todo";
      }
      server.work.projectMembers.push({
        workspaceId: "workspace_birchwood",
        projectId: "prj_roadmap",
        userId: "usr_iris",
        role: "editor",
        createdAt: AT,
      });

      const baseFetch = server.fetch.bind(server);
      const heldStatuses = server.hold("listProjectStatuses");
      server.fetch = (jar) => {
        const send = baseFetch(jar);
        return async (url, init) => {
          const response = await send(url, init);
          const parsed = new URL(url, "http://vanr.test");
          if (parsed.pathname.endsWith("/projects") && (init?.method ?? "GET") === "GET" && response.ok) {
            const payload = (await response.json()) as { projects: typeof server.work.projects };
            return Response.json({
              projects: payload.projects.map((project) =>
                project.id === "prj_roadmap" ? { ...project, statuses: [] } : project,
              ),
            });
          }
          return response;
        };
      };

      const app = await renderApp({ path: MY_WORK, signedInAs: "usr_iris", server });
      await screen.findByRole("heading", { level: 1, name: "My Work" });
      const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
      await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

      await app.user.click(completeBtn);
      await waitFor(() =>
        expect(server.calls.some((call) => call.method === "listProjectStatuses")).toBe(true),
      );

      // Demote usr_iris to viewer in project_members and settle listProjectMembers in QueryClient, then release statuses immediately.
      const irisProjectMember = server.work.projectMembers.find(
        (m) => m.projectId === "prj_roadmap" && m.userId === "usr_iris",
      );
      if (!irisProjectMember) throw new Error("Expected usr_iris project membership");
      irisProjectMember.role = "viewer";
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listProjectMembers"),
      });
      heldStatuses.release();

      await waitFor(() => expect(completeBtn.getAttribute("aria-busy")).not.toBe("true"));
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
      app.unmount();
    }

    // Case 2: member sees workspace project in listProjects (missing done status) -> getProject returns visibility: "private" -> aborts with 0 updateIssue calls.
    {
      const server = newServer();
      seedMyWorkIssues(server, "usr_iris");
      const cat = server.work.projects.find((p) => p.id === "prj_catalogue");
      if (!cat) throw new Error("Expected prj_catalogue");
      const origStatuses = server.work.projectStatuses.filter((s) => s.projectId === "prj_catalogue");
      // Strip done status from listProjects response while getProject returns private + done status.
      const baseFetch = server.fetch.bind(server);
      server.fetch = (jar) => {
        const send = baseFetch(jar);
        return async (url, init) => {
          const response = await send(url, init);
          const parsed = new URL(url, "http://vanr.test");
          if (parsed.pathname.endsWith("/projects") && (init?.method ?? "GET") === "GET" && response.ok) {
            const payload = (await response.json()) as { projects: typeof server.work.projects };
            return Response.json({
              projects: payload.projects.map((project) =>
                project.id === "prj_catalogue"
                  ? {
                      ...project,
                      visibility: "workspace",
                      statuses: origStatuses.filter((s) => s.stage !== "done"),
                    }
                  : project,
              ),
            });
          }
          if (
            parsed.pathname.endsWith("/projects/prj_catalogue/statuses") &&
            (init?.method ?? "GET") === "GET" &&
            response.ok
          ) {
            return Response.json({ statuses: origStatuses.filter((s) => s.stage !== "done") });
          }
          if (
            parsed.pathname.endsWith("/projects/prj_catalogue") &&
            (init?.method ?? "GET") === "GET" &&
            response.ok
          ) {
            const payload = (await response.json()) as { project: typeof cat };
            return Response.json({
              project: { ...payload.project, visibility: "private", statuses: origStatuses },
            });
          }
          return response;
        };
      };

      const app = await renderApp({ path: MY_WORK, signedInAs: "usr_iris", server });
      await screen.findByRole("heading", { level: 1, name: "My Work" });
      const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
      await waitFor(() => expect(completeBtn.hasAttribute("disabled")).toBe(false));

      await app.user.click(completeBtn);
      await waitFor(() => expect(server.calls.some((call) => call.method === "getProject")).toBe(true));
      await waitFor(() => expect(completeBtn.getAttribute("aria-busy")).not.toBe("true"));
      expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
      app.unmount();
    }
  }, 15_000);

  test("S5 (Round 5): prior unobserved getProject 500 error never silently blocks due-date edits or completion in My Work", async () => {
    const server = newServer();
    seedMyWorkIssues(server, "usr_iris");
    server.force("getProject", { kind: "error", status: 500, code: "internal" }, 8);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_iris", server });
    await screen.findByText("This project could not be loaded");

    // Clear server error and navigate to My Work without re-visiting the project screen.
    server.unforce("getProject");
    await act(async () => {
      await app.runtime.router.navigate({ to: MY_WORK });
    });
    await screen.findByRole("heading", { level: 1, name: "My Work" });

    // Due-date edit saves cleanly to the server.
    const dueInput = (await screen.findByLabelText("Due date for #41 Pay press invoice")) as HTMLInputElement;
    const nextDue = isoOffset(3);
    fireEvent.change(dueInput, { target: { value: nextDue } });
    fireEvent.blur(dueInput);
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === "iss_mw_overdue")?.dueDate).toBe(nextDue),
    );

    // 1-click completion also succeeds without leaving My Work.
    const completeBtn = await screen.findByRole("button", { name: "Complete #41 Pay press invoice" });
    await app.user.click(completeBtn);
    await waitFor(() =>
      expect(server.work.issues.find((i) => i.id === "iss_mw_overdue")?.status).toBe("done"),
    );
  }, 15_000);
});
