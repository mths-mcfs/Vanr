// End-to-end journeys for ClickUp-style human project management in both en and pt-BR:
// 1. Sector/Space -> Project -> custom statuses -> CommandPalette (Mod+K) -> List inline edits &
//    atomic bulk action -> Kanban pointer drag & drop + reload -> Calendar & Timeline sync.
// 2. Human task detail: inline subtask, named checklist, uploaded attachment, Wiki & Base row links,
//    and @person + typed @page comment without triggering an agent session.
// 3. My Work 4 buckets + 1-click completion/edit, and Project + Task template save & apply.
// 4. 2-user ACL isolation for a private project and its private attachment.
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { browserOf, principalAgent } from "./helpers.ts";

const textFile = (name: string, body: string) => ({
  name,
  mimeType: "text/plain",
  buffer: Buffer.from(body),
});

function isoOffset(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function okJson<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${what}: HTTP ${response.status()} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** Chooses an option from a Radix Select combobox inside `scope`. */
async function chooseSelect(page: Page, trigger: Locator, optionName: string): Promise<void> {
  await trigger.click();
  await page.getByRole("option", { name: optionName, exact: true }).click();
}

test.describe("human project management", () => {
  test("sector project, custom statuses, Mod+K jump, list inline & bulk, board drag, calendar and timeline sync", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Studio Craft" });
    const ws = owner.workspace.id;
    const api = await apiAs(owner);

    const { sector } = await okJson<{ sector: { id: string; name: string } }>(
      await api.post(`/api/v1/workspaces/${ws}/sectors`, { data: { name: "Editorial" } }),
      "create sector",
    );

    await signIn(owner);
    await page.goto(`/workspace/${ws}/sectors/${sector.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Editorial" })).toBeVisible();

    // Create a project linked to the Sector directly from the Sector's Projects group.
    const projectsGroup = page.getByRole("group", { name: t("sectors", "projects.title") });
    await projectsGroup.getByRole("button", { name: t("sectors", "projects.new") }).click();
    const newDialog = page.getByRole("dialog", { name: t("work", "project.new.title") });
    await newDialog
      .getByRole("textbox", { name: new RegExp(`^${escapeRegExp(t("work", "project.field.name"))}`) })
      .fill("Lançamento Outono");
    await newDialog.getByRole("button", { name: t("work", "project.new.submit") }).click();
    await expect(newDialog).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Lançamento Outono" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/workspace/${ws}/projects/prj_`));
    const projectId = page.url().split("/projects/")[1]?.split("?")[0] ?? "";
    expect(projectId).not.toBe("");

    // Add two custom statuses via Status Manager so we never rely on hardcoded default names.
    await page.getByRole("button", { name: t("work", "project.statuses.action") }).click();
    const statusDialog = page.getByRole("dialog", { name: t("work", "project.statuses.title") });
    const addStatus = async (name: string, stageKey: "stage.todo" | "stage.in_progress") => {
      await chooseSelect(
        page,
        statusDialog.getByRole("combobox", { name: t("work", "project.statuses.stage"), exact: true }),
        t("work", stageKey),
      );
      await statusDialog.getByRole("textbox", { name: t("work", "project.statuses.name") }).fill(name);
      await statusDialog.getByRole("button", { name: t("work", "project.statuses.add") }).click();
      await expect(
        statusDialog.getByRole("textbox", { name: t("work", "project.statuses.nameOf", { name }) }),
      ).toBeVisible();
    };
    await addStatus("Triagem", "stage.todo");
    await addStatus("QA Check", "stage.in_progress");
    // Place QA Check immediately beside Triagem so both custom columns sit side-by-side on the board.
    const moveQaUp = statusDialog.getByRole("button", {
      name: t("work", "project.statuses.moveUp", { name: "QA Check" }),
    });
    await moveQaUp.click();
    await expect(moveQaUp).toBeDisabled();
    await statusDialog
      .getByRole("button", { name: t("common", "action.close") })
      .last()
      .click();
    await expect(statusDialog).toBeHidden();

    const statusBar = page.getByRole("list", { name: t("work", "project.statuses.label") });
    await expect(statusBar.getByText("Triagem")).toBeVisible();
    await expect(statusBar.getByText("QA Check")).toBeVisible();

    // Leave the project, then jump right back via CommandPalette (Mod+K) with accent-folded search.
    await page.goto(`/workspace/${ws}`);
    await expect(page.getByRole("heading", { level: 1, name: owner.workspace.name })).toBeVisible();
    await page.keyboard.press("Control+k");
    const paletteInput = page.getByRole("combobox", { name: t("shell", "palette.title") });
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("lancamento outono");
    const paletteProjects = page.getByRole("group", { name: t("shell", "palette.projects") });
    await expect(paletteProjects.getByRole("option", { name: "Lançamento Outono" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/workspace/${ws}/projects/${projectId}$`));
    await expect(page.getByRole("heading", { level: 1, name: "Lançamento Outono" })).toBeVisible();

    // Quick-add task #1 on the empty project, then quick-add task #2 directly inside custom status "Triagem".
    await page
      .getByRole("button", { name: t("work", "project.list.quickAddIn", { name: "Lançamento Outono" }) })
      .click();
    const firstQuick = page.getByRole("textbox", {
      name: t("work", "project.list.quickAddIn", { name: "Lançamento Outono" }),
    });
    await firstQuick.fill("Draft press kit");
    await firstQuick.press("Enter");
    await expect(page.getByRole("button", { name: /#1\s+Draft press kit/ })).toBeVisible();

    const triagemGroup = page.getByRole("region", { name: "Triagem", exact: true });
    await triagemGroup
      .getByRole("button", { name: t("work", "project.list.quickAddIn", { name: "Triagem" }) })
      .click();
    const triagemInput = triagemGroup.getByRole("textbox", {
      name: t("work", "project.list.quickAddIn", { name: "Triagem" }),
    });
    await triagemInput.fill("Approve print proof");
    await triagemInput.press("Enter");
    await expect(triagemGroup.getByRole("button", { name: /#2\s+Approve print proof/ })).toBeVisible();

    // Inline edits on #1: priority, assignee, and due date.
    const tomorrow = isoOffset(1);
    await chooseSelect(
      page,
      page.getByRole("combobox", { name: t("work", "project.list.priorityOf", { number: 1 }) }),
      t("work", "priority.high"),
    );
    await chooseSelect(
      page,
      page.getByRole("combobox", { name: t("work", "project.list.assigneeOf", { number: 1 }) }),
      owner.name,
    );
    const duePatch = page.waitForResponse((res) => {
      if (res.request().method() !== "PATCH" || !res.url().includes("/issues/") || !res.ok()) return false;
      const body = res.request().postDataJSON() as Record<string, unknown> | null;
      return body !== null && "dueDate" in body;
    });
    await page.getByLabel(t("work", "project.list.dueDateOf", { number: 1 })).fill(tomorrow);
    await duePatch;

    // Multi-select #1 and #2 and apply an atomic bulk priority update.
    await page
      .getByRole("checkbox", {
        name: t("work", "project.list.selectTask", { number: 1, title: "Draft press kit" }),
      })
      .click();
    await page
      .getByRole("checkbox", {
        name: t("work", "project.list.selectTask", { number: 2, title: "Approve print proof" }),
      })
      .click();
    const bulkBar = page.getByRole("region", { name: t("work", "project.bulk.label") });
    await expect(bulkBar.getByText(t("work", "project.bulk.selected", { count: 2 }))).toBeVisible();
    const bulkSaved = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith("/issues/bulk") && res.ok(),
    );
    await chooseSelect(
      page,
      bulkBar.getByRole("combobox", { name: t("work", "project.bulk.priority") }),
      t("work", "priority.urgent"),
    );
    await bulkSaved;
    await expect(
      page.getByRole("combobox", { name: t("work", "project.list.priorityOf", { number: 1 }) }),
    ).toContainText(t("work", "priority.urgent"));
    await expect(
      page.getByRole("combobox", { name: t("work", "project.list.priorityOf", { number: 2 }) }),
    ).toContainText(t("work", "priority.urgent"));

    // Switch to Kanban Board and drag card #2 from custom status "Triagem" into custom status "QA Check".
    await page.getByRole("tab", { name: t("work", "project.view.board") }).click();
    await expect(page.getByRole("region", { name: t("work", "project.board.label") })).toBeVisible();
    const columnOf = (name: string) =>
      page.getByRole("region", { name: new RegExp(`^${escapeRegExp(name)},`) });
    await expect(columnOf("Triagem").getByTestId("board-card-2")).toBeVisible();

    const cardBox = await columnOf("Triagem").getByTestId("board-card-2").boundingBox();
    const targetBox = await columnOf("QA Check").boundingBox();
    if (cardBox === null || targetBox === null) {
      throw new Error("Board card or target column is not visible");
    }
    const moveSaved = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/issues/") && res.ok(),
    );
    await page.mouse.move(cardBox.x + 24, cardBox.y + 14);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 80, { steps: 12 });
    await page.mouse.up();
    await moveSaved;

    await expect(columnOf("QA Check").getByTestId("board-card-2")).toBeVisible();
    await page.reload();
    await expect(columnOf("QA Check").getByTestId("board-card-2")).toBeVisible();

    // Switch to Calendar and confirm dated task #1 appears.
    await page.getByRole("tab", { name: t("work", "project.view.calendar") }).click();
    const calendar = page.getByRole("region", { name: t("work", "project.calendar.label") });
    await expect(calendar).toBeVisible();
    await expect(calendar.getByText("Draft press kit")).toBeVisible();

    // Switch to Timeline, schedule undated task #2 from the unscheduled tray, and confirm dates persist in List.
    await page.getByRole("tab", { name: t("work", "project.view.timeline") }).click();
    await expect(page.getByRole("region", { name: t("work", "project.timeline.label") })).toBeVisible();
    const unscheduled = page.getByRole("region", { name: t("work", "project.timeline.unscheduled") });
    await expect(unscheduled.getByText("Approve print proof")).toBeVisible();

    const scheduleSaved = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/issues/") && res.ok(),
    );
    await unscheduled
      .getByRole("listitem")
      .filter({ hasText: "Approve print proof" })
      .getByRole("button", { name: /#2/ })
      .last()
      .click();
    await scheduleSaved;
    await expect(unscheduled.getByText("Approve print proof")).toHaveCount(0);

    await page.getByRole("tab", { name: t("work", "project.view.list") }).click();
    await page.reload();
    await expect(page.getByLabel(t("work", "project.list.startDateOf", { number: 2 }))).not.toHaveValue("");
    await expect(page.getByLabel(t("work", "project.list.dueDateOf", { number: 2 }))).not.toHaveValue("");
  });

  test("human task detail: subtask, named checklist, attachment, Wiki & Base row links, and @person/@page comment without triggering agent", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Editorial Desk" });
    const teammate = await seedUser({ joins: { by: owner, role: "member" } });
    const ws = owner.workspace.id;
    const api = await apiAs(owner);

    // Ensure the workspace Principal Agent exists so we prove @page / @person never spawns an agent session.
    await principalAgent(api, owner, { name: "Quill" });

    // Seed a Wiki page, a Base with a row, a Project, and a Task inside the project.
    await okJson<{ slug: string }>(
      await api.post(`/api/v1/workspaces/${ws}/wiki/pages`, {
        data: { title: "Press guidelines", body: "Use 300dpi CMYK on coated stock." },
      }),
      "create wiki page",
    );
    await okJson<{ id: string }>(
      await api.post(`/api/v1/workspaces/${ws}/bases/import`, {
        data: { title: "Suppliers", csv: "Name,City\nNorthpaper,Curitiba" },
      }),
      "import base",
    );
    const { project } = await okJson<{ project: { id: string } }>(
      await api.post(`/api/v1/workspaces/${ws}/projects`, {
        data: { name: "Spring Issue", visibility: "workspace" },
      }),
      "create project",
    );
    const issue = await okJson<{ id: string; number: number }>(
      await api.post(`/api/v1/workspaces/${ws}/issues`, {
        data: { title: "Prepare cover art", projectId: project.id },
      }),
      "create issue",
    );

    await signIn(owner);
    await page.goto(`/workspace/${ws}/issues/${issue.number}`);
    await expect(page.getByRole("heading", { level: 1, name: "Prepare cover art" })).toBeVisible();

    // Human-first defaults: no USD cap or acceptance criteria controls shown outside the Delegation & AI drawer.
    await expect(page.getByText(t("work", "issue.sessionCap"))).toHaveCount(0);
    await expect(page.getByRole("region", { name: t("work", "issue.criteria") })).toHaveCount(0);

    // 1. Inline subtask creation & completion.
    const relations = page.getByRole("region", { name: t("work", "relations.title") });
    const subInput = relations.getByRole("textbox", { name: t("work", "relations.newSubTitle") });
    await subInput.fill("Check CMYK bleed");
    await subInput.press("Enter");
    await expect(relations.getByRole("link", { name: /Check CMYK bleed/ })).toBeVisible();
    await relations.getByRole("checkbox", { name: /Check CMYK bleed/ }).click();

    // 2. Named checklist + check an item.
    const checklists = page.getByRole("region", { name: t("work", "checklists.title") });
    await checklists.getByRole("button", { name: t("work", "checklists.add") }).click();
    await checklists.getByRole("textbox", { name: t("work", "checklists.newTitle") }).fill("Pre-flight");
    await checklists.getByRole("button", { name: t("work", "form.add") }).click();
    const itemInput = checklists.getByRole("textbox", {
      name: t("work", "checklists.addItemIn", { title: "Pre-flight" }),
    });
    await itemInput.fill("Embed fonts");
    await itemInput.press("Enter");
    await checklists.getByRole("checkbox", { name: "Embed fonts" }).click();
    await expect(checklists.getByText("1/1")).toBeVisible();

    // 3. Upload an attachment directly on the task.
    const attachments = page.getByRole("region", { name: t("work", "attachments.title") });
    await attachments
      .getByTestId("task-attachments-upload")
      .setInputFiles(textFile("cover-spec.txt", "300dpi CMYK bleed 3mm"));
    await expect(
      attachments.getByRole("link", {
        name: t("work", "attachments.openInDrive", { name: "cover-spec.txt" }),
      }),
    ).toBeVisible();

    // 4. Link both the Wiki page and the Base row in TaskLinksPanel.
    const links = page.getByRole("region", { name: t("work", "links.title") });
    await links.getByRole("button", { name: t("work", "links.add") }).click();
    await links.getByRole("button", { name: /Press guidelines/ }).click();
    await expect(links.getByRole("link", { name: "Press guidelines" })).toBeVisible();

    await links.getByRole("button", { name: t("work", "links.add") }).click();
    await links.getByRole("button", { name: t("work", "links.kind.base_row"), exact: true }).click();
    await chooseSelect(page, links.getByRole("combobox", { name: t("work", "links.pickBase") }), "Suppliers");
    await links.getByRole("button", { name: "Northpaper" }).click();
    await expect(links.getByRole("link", { name: "Northpaper" })).toBeVisible();

    // 5. Post a comment mentioning @person and referencing @page without triggering an agent.
    const composer = page.getByRole("textbox", { name: t("work", "issue.comment") });
    await composer.click();
    await composer.pressSequentially("Please review @");
    const suggestions = page.getByRole("listbox", { name: t("work", "composer.suggestions") });
    await expect(suggestions).toBeVisible();
    await suggestions.getByRole("option", { name: new RegExp(escapeRegExp(teammate.name)) }).click();
    await composer.pressSequentially("see @Press");
    await expect(suggestions).toBeVisible();
    await suggestions.getByRole("option", { name: /Press guidelines/ }).click();

    await expect(
      page.getByRole("list", { name: t("work", "composer.pageRefs") }).getByText("Press guidelines"),
    ).toBeVisible();
    await page.getByRole("button", { name: t("work", "issue.commentSend") }).click();

    const activity = page.getByRole("region", { name: t("work", "issue.activity") });
    await expect(activity.getByText(/Please review/)).toBeVisible();
    await expect(
      activity
        .getByRole("list", { name: t("work", "composer.commentPageRefs") })
        .getByRole("link", { name: "Press guidelines" }),
    ).toBeVisible();

    // Everything persists cleanly after reload, and no agent session was started.
    await page.reload();
    await expect(relations.getByRole("link", { name: /Check CMYK bleed/ })).toBeVisible();
    await expect(checklists.getByText("1/1")).toBeVisible();
    await expect(
      attachments.getByRole("link", {
        name: t("work", "attachments.openInDrive", { name: "cover-spec.txt" }),
      }),
    ).toBeVisible();
    await expect(links.getByRole("link", { name: "Press guidelines" })).toBeVisible();
    await expect(links.getByRole("link", { name: "Northpaper" })).toBeVisible();
    await expect(
      activity
        .getByRole("list", { name: t("work", "composer.commentPageRefs") })
        .getByRole("link", { name: "Press guidelines" }),
    ).toBeVisible();

    const { sessions } = await okJson<{ sessions: unknown[] }>(
      await api.get(`/api/v1/workspaces/${ws}/issues/${issue.id}/sessions`),
      "list issue sessions",
    );
    expect(sessions).toHaveLength(0);
  });

  test("My Work 4 buckets, 1-click completion/edit, and project & task templates round-trip", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Template Studio" });
    const ws = owner.workspace.id;
    const api = await apiAs(owner);

    const me = await okJson<{ user: { id: string } }>(await api.get("/api/v1/me"), "get me");
    const { project } = await okJson<{ project: { id: string } }>(
      await api.post(`/api/v1/workspaces/${ws}/projects`, {
        data: { name: "Launch Kit", visibility: "workspace" },
      }),
      "create project",
    );

    const createTask = async (title: string, dueDate: string | null) =>
      okJson<{ id: string; number: number }>(
        await api.post(`/api/v1/workspaces/${ws}/issues`, {
          data: {
            title,
            projectId: project.id,
            assignee: { type: "person", id: me.user.id },
            ...(dueDate !== null && { dueDate }),
          },
        }),
        `create task ${title}`,
      );

    const overdue = await createTask("Fix press alignment", isoOffset(-2));
    const today = await createTask("Send client proofs", isoOffset(0));
    const upcoming = await createTask("Order kraft boxes", isoOffset(5));
    await createTask("Sort ink swatches", null);

    // Seed a checklist on `today` so template cloning preserves checklist structure.
    const { checklist } = await okJson<{ checklist: { id: string } }>(
      await api.post(`/api/v1/workspaces/${ws}/issues/${today.id}/checklists`, {
        data: { title: "Proof sign-off" },
      }),
      "create checklist",
    );
    await okJson(
      await api.post(`/api/v1/workspaces/${ws}/issues/${today.id}/checklists/${checklist.id}/items`, {
        data: { title: "Confirm paper weight" },
      }),
      "create checklist item",
    );

    await signIn(owner);
    await page.goto(`/workspace/${ws}/my-work`);
    await expect(page.getByRole("heading", { level: 1, name: t("work", "myWork.title") })).toBeVisible();

    const bucket = (key: "overdue" | "today" | "upcoming" | "noDate") =>
      page.getByRole("list", { name: new RegExp(`^${escapeRegExp(t("work", `myWork.bucket.${key}`))}`) });

    await expect(bucket("overdue").getByText("Fix press alignment")).toBeVisible();
    await expect(bucket("today").getByText("Send client proofs")).toBeVisible();
    await expect(bucket("upcoming").getByText("Order kraft boxes")).toBeVisible();
    await expect(bucket("noDate").getByText("Sort ink swatches")).toBeVisible();

    // Inline priority edit + 1-click completion on My Work.
    const priorityPatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/issues/") && res.ok(),
    );
    await chooseSelect(
      page,
      page.getByRole("combobox", {
        name: t("work", "myWork.priorityFor", { number: upcoming.number, title: "Order kraft boxes" }),
      }),
      t("work", "priority.high"),
    );
    await priorityPatch;

    const completePatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/issues/") && res.ok(),
    );
    await page
      .getByRole("button", {
        name: t("work", "myWork.complete", { number: overdue.number, title: "Fix press alignment" }),
      })
      .click();
    await completePatch;
    await expect(page.getByText("Fix press alignment")).toHaveCount(0);

    await page.reload();
    await expect(page.getByText("Fix press alignment")).toHaveCount(0);
    await expect(
      page.getByRole("combobox", {
        name: t("work", "myWork.priorityFor", { number: upcoming.number, title: "Order kraft boxes" }),
      }),
    ).toContainText(t("work", "priority.high"));

    // Save project as a reusable template and instantiate a new project from it.
    await page.goto(`/workspace/${ws}/projects/${project.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Launch Kit" })).toBeVisible();
    await page.getByRole("button", { name: t("work", "templates.action") }).click();
    await page.getByRole("menuitem", { name: t("work", "templates.saveProject") }).click();
    const saveProjectDialog = page.getByRole("dialog", { name: t("work", "templates.saveProject") });
    await saveProjectDialog
      .getByRole("textbox", { name: new RegExp(`^${escapeRegExp(t("work", "templates.field.name"))}`) })
      .fill("Quarterly Launch Template");
    const saveProjectBtn = saveProjectDialog.getByRole("button", {
      name: t("work", "templates.save.submit"),
    });
    await expect(saveProjectBtn).toBeEnabled();
    await saveProjectBtn.click();
    await expect(saveProjectDialog).toBeHidden();

    // Save task as a reusable template from the task detail page.
    await page.goto(`/workspace/${ws}/issues/${today.number}`);
    await expect(page.getByRole("heading", { level: 1, name: "Send client proofs" })).toBeVisible();
    await page.getByRole("button", { name: t("work", "issue.more") }).click();
    await page.getByRole("menuitem", { name: t("work", "templates.saveTask") }).click();
    const saveTaskDialog = page.getByRole("dialog", { name: t("work", "templates.saveTask") });
    await saveTaskDialog
      .getByRole("textbox", { name: new RegExp(`^${escapeRegExp(t("work", "templates.field.name"))}`) })
      .fill("Proofing Checklist Template");
    await chooseSelect(
      page,
      saveTaskDialog.getByRole("combobox", { name: t("work", "templates.scope.label") }),
      t("work", "templates.scope.workspace"),
    );
    const saveTaskBtn = saveTaskDialog.getByRole("button", { name: t("work", "templates.save.submit") });
    await expect(saveTaskBtn).toBeEnabled();
    await saveTaskBtn.click();
    await expect(saveTaskDialog).toBeHidden();

    // Apply the project template to create a new project "Q2 Launch".
    await page.goto(`/workspace/${ws}/projects/${project.id}`);
    await page.getByRole("button", { name: t("work", "templates.action") }).click();
    await page.getByRole("menuitem", { name: t("work", "templates.newProjectFromTemplate") }).click();
    const projectGallery = page.getByRole("dialog", { name: t("work", "templates.gallery.projectTitle") });
    await projectGallery
      .getByRole("listitem")
      .filter({ hasText: "Quarterly Launch Template" })
      .getByRole("button", { name: t("work", "templates.use") })
      .click();
    const applyProjectDialog = page.getByRole("dialog", { name: "Quarterly Launch Template" });
    await applyProjectDialog
      .getByRole("textbox", { name: new RegExp(`^${escapeRegExp(t("work", "project.field.name"))}`) })
      .fill("Q2 Launch");
    await applyProjectDialog
      .getByRole("button", { name: t("work", "templates.applyProject.submit") })
      .click();
    await expect(page.getByRole("heading", { level: 1, name: "Q2 Launch" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Send client proofs/ })).toBeVisible();

    // Apply the task template inside "Q2 Launch" and verify persistence after reload.
    await page.getByRole("button", { name: t("work", "templates.action") }).click();
    await page.getByRole("menuitem", { name: t("work", "templates.newTaskFromTemplate") }).click();
    const taskGallery = page.getByRole("dialog", { name: t("work", "templates.gallery.taskTitle") });
    await taskGallery
      .getByRole("listitem")
      .filter({ hasText: "Proofing Checklist Template" })
      .getByRole("button", { name: t("work", "templates.use") })
      .click();
    const applyTaskDialog = page.getByRole("dialog", { name: "Proofing Checklist Template" });
    await applyTaskDialog
      .getByRole("textbox", { name: new RegExp(`^${escapeRegExp(t("work", "templates.field.taskTitle"))}`) })
      .fill("Q2 Final Proof");
    await applyTaskDialog.getByRole("button", { name: t("work", "templates.applyTask.submit") }).click();
    await expect(applyTaskDialog).toBeHidden();
    await expect(page.getByRole("button", { name: /Q2 Final Proof/ })).toBeVisible();

    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Q2 Launch" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Q2 Final Proof/ })).toBeVisible();
  });

  test("2-user ACL isolation: non-member cannot see private project, its tasks, or its private attachment", async ({
    page,
    browser,
    server,
    locale,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Vault Press" });
    const outsider = await seedUser({ joins: { by: owner, role: "member" } });
    const ws = owner.workspace.id;
    const ownerApi = await apiAs(owner);
    const outsiderApi = await apiAs(outsider);

    const outsiderMe = await okJson<{ user: { id: string } }>(
      await outsiderApi.get("/api/v1/me"),
      "outsider me",
    );
    const outsiderId = outsiderMe.user.id;

    // Seed one visible public project + task so negative assertions never pass while sidebar/palette/search are still loading.
    const { project: publicProject } = await okJson<{ project: { id: string } }>(
      await ownerApi.post(`/api/v1/workspaces/${ws}/projects`, {
        data: { name: "Public Showcase", visibility: "workspace" },
      }),
      "create public project",
    );
    await okJson<{ id: string; number: number }>(
      await ownerApi.post(`/api/v1/workspaces/${ws}/issues`, {
        data: { title: "Showcase Brief", projectId: publicProject.id },
      }),
      "create public task",
    );

    const { project: secretProject } = await okJson<{ project: { id: string } }>(
      await ownerApi.post(`/api/v1/workspaces/${ws}/projects`, {
        data: { name: "Secret Vault", visibility: "private" },
      }),
      "create private project",
    );
    // Temporarily add the second user so we can assign "Siriema" to them, verify it appears in My Work, then revoke access.
    await okJson<{ member: { userId: string } }>(
      await ownerApi.post(`/api/v1/workspaces/${ws}/projects/${secretProject.id}/members`, {
        data: { userId: outsiderId, role: "editor" },
      }),
      "add temporary project member",
    );
    const secretTask = await okJson<{ id: string; number: number }>(
      await ownerApi.post(`/api/v1/workspaces/${ws}/issues`, {
        data: {
          title: "Siriema",
          projectId: secretProject.id,
          dueDate: isoOffset(0),
          assignee: { type: "person", id: outsiderId },
        },
      }),
      "create private task",
    );

    // Owner uploads a private attachment scoped to the private project via the task detail screen.
    await signIn(owner);
    await page.goto(`/workspace/${ws}/issues/${secretTask.number}`);
    await expect(page.getByRole("heading", { level: 1, name: "Siriema" })).toBeVisible();
    const attachments = page.getByRole("region", { name: t("work", "attachments.title") });
    await attachments
      .getByTestId("task-attachments-upload")
      .setInputFiles(textFile("siriema-plan.txt", "Confidential siriema blueprint"));
    await expect(
      attachments.getByRole("link", {
        name: t("work", "attachments.openInDrive", { name: "siriema-plan.txt" }),
      }),
    ).toBeVisible();

    const refreshed = await okJson<{ files: string[] }>(
      await ownerApi.get(`/api/v1/workspaces/${ws}/issues/seq/${secretTask.number}`),
      "fetch private task files",
    );
    const privateFileId = refreshed.files[0];
    expect(privateFileId).toBeDefined();

    // Positive controls for the owner: owner can read the private task/attachment via API, and global search is live (indexes public tasks, while private-project tasks/files stay out of search_chunks by design).
    expect((await ownerApi.get(`/api/v1/workspaces/${ws}/files/${privateFileId}`)).status()).toBe(200);
    const ownerDrive = await okJson<{ files: { id: string }[] }>(
      await ownerApi.get(`/api/v1/workspaces/${ws}/files`),
      "owner list files",
    );
    expect(ownerDrive.files.some((file) => file.id === privateFileId)).toBe(true);
    const ownerIssues = await okJson<{ issues: { id: string }[] }>(
      await ownerApi.get(`/api/v1/workspaces/${ws}/issues?q=Siriema`),
      "owner search issues",
    );
    expect(ownerIssues.issues.some((issue) => issue.id === secretTask.id)).toBe(true);
    await expect
      .poll(async () => {
        const res = await ownerApi.get(`/api/v1/workspaces/${ws}/search?q=Showcase`);
        expect(res.ok()).toBe(true);
        const { hits } = (await res.json()) as { hits: { title?: string | null }[] };
        return hits.some((hit) => (hit.title ?? "").includes("Showcase Brief"));
      })
      .toBe(true);

    // Second user opens the workspace in an isolated browser context.
    const outsiderContext = await browserOf(browser, server, outsiderApi, locale);
    try {
      const other = await outsiderContext.newPage();

      // Positive control before revocation: assigned task "Siriema" appears in My Work while member.
      await other.goto(`/workspace/${ws}/my-work`);
      await expect(
        other.getByRole("button", {
          name: t("work", "myWork.openTask", { number: secretTask.number, title: "Siriema" }),
        }),
      ).toBeVisible();

      // Revoke membership from the private project.
      const revokeRes = await ownerApi.delete(
        `/api/v1/workspaces/${ws}/projects/${secretProject.id}/members/${outsiderId}`,
      );
      expect(revokeRes.ok(), `revoke member: ${revokeRes.status()}`).toBe(true);

      // 1. Sidebar and CommandPalette show the public project (loaded) and hide the revoked private project completely.
      await other.goto(`/workspace/${ws}/issues`);
      await expect(other.getByRole("heading", { level: 1, name: t("shell", "route.issues") })).toBeVisible();
      const sidebar = other.getByRole("complementary", { name: t("shell", "sidebar.label") });
      await expect(sidebar.getByRole("link", { name: /Public Showcase/ })).toBeVisible();
      await expect(sidebar.getByRole("link", { name: /Secret Vault/ })).toHaveCount(0);

      await other.keyboard.press("Control+k");
      const paletteInput = other.getByRole("combobox", { name: t("shell", "palette.title") });
      await expect(paletteInput).toBeVisible();
      const paletteProjects = other.getByRole("group", { name: t("shell", "palette.projects") });
      await expect(
        paletteProjects.getByRole("option", { name: "Public Showcase", exact: true }),
      ).toBeVisible();
      await expect(paletteProjects.getByRole("option", { name: "Secret Vault", exact: true })).toHaveCount(0);
      await paletteInput.fill("Secret Vault");
      await expect(other.getByText(t("shell", "palette.none"))).toBeVisible();
      await expect(other.getByRole("option", { name: "Secret Vault", exact: true })).toHaveCount(0);
      await other.keyboard.press("Escape");

      // 2. Direct project URL shows the clean 404 screen with zero leak of the project name.
      await other.goto(`/workspace/${ws}/projects/${secretProject.id}`);
      await expect(other.getByText(t("work", "project.missing.title"))).toBeVisible();
      await expect(other.getByText("Secret Vault")).toHaveCount(0);

      // 3. My Work no longer reveals assigned task "Siriema" after revocation, and global search hides it.
      await other.goto(`/workspace/${ws}/my-work`);
      await expect(other.getByText(t("work", "myWork.empty.title"))).toBeVisible();
      await expect(other.getByText("Siriema")).toHaveCount(0);

      await other.goto(`/workspace/${ws}/search?q=Showcase`);
      await expect(other.getByRole("link", { name: /Showcase Brief/ })).toBeVisible();

      await other.goto(`/workspace/${ws}/search?q=Siriema`);
      await expect(other.getByText(t("files", "search.none", { q: "Siriema" }))).toBeVisible();
      await expect(other.getByRole("link", { name: /Siriema/ })).toHaveCount(0);

      const outsiderIssues = await okJson<{ issues: { id: string }[] }>(
        await outsiderApi.get(`/api/v1/workspaces/${ws}/issues?q=Siriema`),
        "outsider search issues",
      );
      expect(outsiderIssues.issues.some((issue) => issue.id === secretTask.id)).toBe(false);

      // 4. Direct API and Drive access to the private project, task, and private attachment return 404/empty.
      expect((await outsiderApi.get(`/api/v1/workspaces/${ws}/projects/${secretProject.id}`)).status()).toBe(
        404,
      );
      expect(
        (await outsiderApi.get(`/api/v1/workspaces/${ws}/issues/seq/${secretTask.number}`)).status(),
      ).toBe(404);
      expect((await outsiderApi.get(`/api/v1/workspaces/${ws}/files/${privateFileId}`)).status()).toBe(404);
      expect((await outsiderApi.get(`/api/v1/workspaces/${ws}/files/${privateFileId}/blob`)).status()).toBe(
        404,
      );
      const driveList = await okJson<{ files: { id: string }[] }>(
        await outsiderApi.get(`/api/v1/workspaces/${ws}/files`),
        "outsider list files",
      );
      expect(driveList.files.some((file) => file.id === privateFileId)).toBe(false);
    } finally {
      await outsiderContext.close();
    }
  });
});
