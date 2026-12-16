import { describe, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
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

    // Private project viewer Iris: cannot see "New task from template" and cannot save with project scope.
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
});
