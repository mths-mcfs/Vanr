import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { queryKey } from "@vanr/client/react";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { placeCard, stepCard } from "./ProjectBoardView.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

function seedCatalogueBoard(server: FakeServer) {
  // Give prj_catalogue a custom review status in addition to its default columns.
  const statuses = server.work.projectStatuses.filter((st) => st.projectId === "prj_catalogue");
  const doneStatus = statuses.find((st) => st.stage === "done");
  if (doneStatus !== undefined) doneStatus.position = 3;
  server.work.projectStatuses.push({
    id: "col_prj_catalogue_qa",
    workspaceId: "workspace_birchwood",
    projectId: "prj_catalogue",
    name: "QA review",
    stage: "reviewing",
    color: "violet",
    position: 2,
    agentId: null,
  });

  server.work.workTags.push(
    {
      id: "wtag_print",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "print",
      color: "rose",
      createdAt: AT,
    },
    {
      id: "wtag_release",
      workspaceId: "workspace_birchwood",
      projectId: null,
      name: "release",
      color: "cobalt",
      createdAt: AT,
    },
  );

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
  first.dueDate = "2026-11-11"; // overdue relative to TEST_NOW (2026-11-14)
  first.labels = ["print"];
  first.boardPosition = 1000;
  first.delegate = { type: "agent", id: "agt_scout" };
  first.sessionCapUsd = 12.5;

  second.projectId = "prj_catalogue";
  second.columnId = "col_prj_catalogue_todo";
  second.status = "todo";
  second.priority = "medium"; // Normal
  second.assignee = { type: "person", id: "usr_ana" };
  second.dueDate = "2026-11-20"; // upcoming
  second.labels = ["release"];
  second.boardPosition = 2000;

  third.projectId = "prj_catalogue";
  third.columnId = "col_prj_catalogue_done";
  third.status = "done";
  third.priority = "none";
  third.assignee = null;
  third.dueDate = "2026-11-01"; // past date, but closed so NOT overdue
  third.labels = [];
  third.boardPosition = 1000;

  // Make #1 blocked by #2 (open) and give #1 a subtask (#4, done) + another open subtask (#5)
  server.work.extras.blocks.push({
    blockedId: first.id,
    blockerId: second.id,
  });

  server.work.issues.push(
    {
      ...third,
      id: "iss_sub_done",
      number: 4,
      title: "Check ink stock",
      columnId: "col_prj_catalogue_done",
      status: "done",
      dueDate: null,
      boardPosition: 2000,
    },
    {
      ...second,
      id: "iss_sub_open",
      number: 5,
      title: "Verify paper weight",
      columnId: "col_prj_catalogue_in_progress",
      status: "in_progress",
      dueDate: null,
      labels: [],
      boardPosition: 1000,
    },
  );
  server.work.extras.parents.set("iss_sub_done", first.id);
  server.work.extras.parents.set("iss_sub_open", first.id);

  return { first, second, third };
}

function columnCards(region: HTMLElement): string[] {
  return within(region)
    .queryAllByRole("listitem")
    .map((item) => item.querySelector(".project-board-card__title")?.textContent ?? "");
}

async function pickSelectOption(
  app: Awaited<ReturnType<typeof renderApp>>,
  combobox: HTMLElement,
  name: string | RegExp,
) {
  await act(async () => {
    combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await app.user.click(await screen.findByRole("option", { name }));
}

describe("ProjectBoardView placement helpers", () => {
  test("placeCard and stepCard handle across-column and within-column limits", () => {
    const start = [["a", "b"], [], ["c"]] as const;
    expect(placeCard(start, "a", 0, 1)).toEqual([["b", "a"], [], ["c"]]);
    expect(stepCard(start, "a", "down", { across: true, within: true })).toEqual([["b", "a"], [], ["c"]]);
    expect(stepCard(start, "a", "down", { across: true, within: false })).toBe(start);
    expect(stepCard(start, "a", "right", { across: true, within: false })).toEqual([["b"], ["a"], ["c"]]);
    expect(stepCard(start, "a", "left", { across: true, within: true })).toBe(start);
  });
});

describe("ProjectBoardView", () => {
  test("switches from List to Board in 1 click, renders custom columns and human cards without AI noise, and opens TaskPeek", async () => {
    const server = newServer();
    const { first } = seedCatalogueBoard(server);

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    // Seed cached checklists for #1 to verify checklist badge without extra requests.
    app.runtime.queryClient.setQueryData(
      queryKey(app.runtime.api.client, "listIssueChecklists", {
        workspaceId: "workspace_birchwood",
        issueId: first.id,
      }),
      [
        {
          id: "cl_1",
          issueId: first.id,
          title: "Sign-off",
          position: 0,
          createdAt: AT,
          updatedAt: AT,
          items: [
            {
              id: "cli_1",
              checklistId: "cl_1",
              title: "Proofread",
              done: true,
              assigneeId: null,
              dueDate: null,
              position: 0,
              createdAt: AT,
              updatedAt: AT,
            },
            {
              id: "cli_2",
              checklistId: "cl_1",
              title: "Approve color",
              done: false,
              assigneeId: null,
              dueDate: null,
              position: 1,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        },
      ],
    );

    // 1-click switch to Board tab
    await app.user.click(screen.getByRole("tab", { name: "Board" }));
    await screen.findByRole("region", { name: "Project board" });
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=board`);

    const todoCol = await screen.findByRole("region", { name: /^To do, 2 cards$/ });
    const inProgressCol = screen.getByRole("region", { name: /^In progress, 1 cards$/ });
    const qaCol = screen.getByRole("region", { name: /^QA review, 0 cards$/ });
    const doneCol = screen.getByRole("region", { name: /^Done, 2 cards$/ });

    expect(columnCards(todoCol)).toEqual(["Reprint the spring catalogue", "Draft the release notes"]);
    expect(columnCards(inProgressCol)).toEqual(["Verify paper weight"]);
    expect(within(qaCol).getByText("Nothing here")).toBeDefined();
    expect(columnCards(doneCol)).toEqual(["Archive the old invoices", "Check ink stock"]);

    // Verify human card #1: priority, overdue highlight, human assignee, colored tag, subtasks, checklist, blocked, zero AI noise
    const card1 = screen.getByTestId("board-card-1");
    expect(within(card1).getByText("#1")).toBeDefined();
    expect(within(card1).getByText("High")).toBeDefined();
    expect(within(card1).getByRole("img", { name: "Priority: High" })).toBeDefined();
    expect(within(card1).getByText("Jonas Lind")).toBeDefined();
    expect(within(card1).getByRole("img", { name: "Jonas Lind" })).toBeDefined();
    const printTag = within(card1).getByText("print");
    expect(printTag.getAttribute("data-tone")).toBe("rose");
    const overdueBadge = card1.querySelector<HTMLElement>(".project-board-card__due");
    expect(overdueBadge?.getAttribute("data-overdue")).toBe("true");
    expect(within(card1).getByText("1/2 sub-issues")).toBeDefined();
    expect(within(card1).getByText("1/2 checklist items")).toBeDefined();
    expect(within(card1).getByText("Blocked")).toBeDefined();
    // Zero technical AI/USD/tool-log controls on card
    expect(within(card1).queryByText(/Scout/) === null).toBe(true);
    expect(within(card1).queryByText(/12\.5|US\$/) === null).toBe(true);

    // Card #2 has medium priority rendered as "Normal" and upcoming due date (not overdue)
    const card2 = screen.getByTestId("board-card-2");
    expect(within(card2).getByText("Normal")).toBeDefined();
    expect(card2.querySelector(".project-board-card__due")?.getAttribute("data-overdue")).toBeNull();
    expect(within(card2).getByText("release").getAttribute("data-tone")).toBe("cobalt");

    // Card #3 has priority "none" (omitted) and past date on closed issue (NOT overdue)
    const card3 = screen.getByTestId("board-card-3");
    expect(within(card3).queryByRole("img", { name: /Priority:/ }) === null).toBe(true);
    expect(card3.querySelector(".project-board-card__due")?.getAttribute("data-overdue")).toBeNull();

    // Clicking card title opens TaskPeek
    await app.user.click(within(card1).getByRole("button", { name: "Reprint the spring catalogue" }));
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?view=board&task=1`);
  });

  test("quick-add in a column footer inherits columnId and appends the created card", async () => {
    const server = newServer();
    seedCatalogueBoard(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=board`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project board" });

    await app.user.click(screen.getByRole("button", { name: "Add task in QA review" }));
    const input = screen.getByRole("textbox", { name: "Add task in QA review" });
    await app.user.type(input, "Inspect binding glue{Enter}");

    expect(await screen.findByText(/#6 created/)).toBeDefined();
    await waitFor(() => {
      const created = server.work.issues.find((issue) => issue.title === "Inspect binding glue");
      expect(created?.projectId).toBe("prj_catalogue");
      expect(created?.columnId).toBe("col_prj_catalogue_qa");
    });
    const qaCol = await screen.findByRole("region", { name: /^QA review, 1 cards$/ });
    expect(columnCards(qaCol)).toEqual(["Inspect binding glue"]);
  });

  test("moves cards across columns and reorders manually via keyboard carry and accessible menu sending after", async () => {
    const server = newServer();
    const { first, second } = seedCatalogueBoard(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=board`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project board" });

    // 1. Reorder #1 below #2 within To do using keyboard carry
    const grab1 = screen.getByRole("button", { name: "Move #1" });
    await act(async () => grab1.focus());
    fireEvent.keyDown(grab1, { key: " " });
    expect(screen.getByRole("status").textContent).toBe("#1 picked up in To do, position 1 of 2.");
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowDown" });
    expect(screen.getByRole("status").textContent).toBe("#1 is over To do, position 2 of 2.");
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });

    await waitFor(() => {
      const patchCall = server.calls.find(
        (call) => call.method === "updateIssue" && call.params.issueId === first.id,
      );
      expect(patchCall?.params.after).toBe(second.id);
      expect(patchCall?.params.columnId).toBeUndefined();
    });
    await waitFor(() =>
      expect(columnCards(screen.getByRole("region", { name: /^To do, 2 cards$/ }))).toEqual([
        "Draft the release notes",
        "Reprint the spring catalogue",
      ]),
    );

    // 2. Escape cancels carry without sending an API request
    const callsBeforeEscape = server.calls.filter((call) => call.method === "updateIssue").length;
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "Escape" });
    expect(screen.getByRole("status").textContent).toBe("#1 went back to To do.");
    expect(server.calls.filter((call) => call.method === "updateIssue").length).toBe(callsBeforeEscape);

    // 3. Cross-column move via accessible menu fallback
    await app.user.click(screen.getByRole("button", { name: "Move options for #2" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "QA review" }));

    await waitFor(() => {
      const moved = server.work.issues.find((issue) => issue.id === second.id);
      expect(moved?.columnId).toBe("col_prj_catalogue_qa");
    });
    await waitFor(() =>
      expect(columnCards(screen.getByRole("region", { name: /^QA review, 1 cards$/ }))).toEqual([
        "Draft the release notes",
      ]),
    );
  });

  test("restricts intra-column reorder and omits after when an explicit sort is active", async () => {
    const server = newServer();
    const { first } = seedCatalogueBoard(server);

    const app = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=board`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("region", { name: "Project board" });

    // Switch sort to Priority
    await pickSelectOption(app, screen.getByRole("combobox", { name: "Sort by" }), "Priority");
    expect(await screen.findByText("Sorted by Priority. Dragging changes status only.")).toBeDefined();

    // Accessible menu must NOT offer Move up / Move down while sorted explicitly
    await app.user.click(screen.getByRole("button", { name: "Move options for #1" }));
    expect(screen.queryByRole("menuitem", { name: "Move up" }) === null).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Move down" }) === null).toBe(true);
    await app.user.keyboard("{Escape}");

    // Keyboard ArrowDown inside column does nothing and sends no updateIssue call
    const grab1 = screen.getByRole("button", { name: "Move #1" });
    fireEvent.keyDown(grab1, { key: " " });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);

    // Keyboard ArrowRight across column changes status ONLY (no `after` in PATCH body)
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });

    await waitFor(() => {
      const patchCall = server.calls.find(
        (call) => call.method === "updateIssue" && call.params.issueId === first.id,
      );
      expect(patchCall?.params.columnId).toBe("col_prj_catalogue_in_progress");
      expect("after" in (patchCall?.params ?? {})).toBe(false);
    });
  });

  test("reverts optimistic move and invalidates getProject, listProjectMembers, listIssues, and getMe on 403", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected issue #1");
    first.projectId = "prj_roadmap";
    first.columnId = "col_prj_roadmap_todo";
    first.status = "todo";

    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=board`,
      signedInAs: "usr_iris",
      server,
    });
    await screen.findByRole("region", { name: "Project board" });

    const callsBefore = {
      getProject: server.calls.filter((c) => c.method === "getProject").length,
      listProjectMembers: server.calls.filter((c) => c.method === "listProjectMembers").length,
      listIssues: server.calls.filter((c) => c.method === "listIssues").length,
      getMe: server.calls.filter((c) => c.method === "getMe").length,
    };

    server.force("updateIssue", { kind: "error", status: 403, code: "forbidden" }, 4);

    await app.user.click(screen.getByRole("button", { name: "Move options for #1" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "In progress" }));

    expect(await screen.findByText("#1 could not be moved, so it went back")).toBeDefined();
    await waitFor(() =>
      expect(columnCards(screen.getByRole("region", { name: /^To do, 1 cards$/ }))).toEqual([
        "Reprint the spring catalogue",
      ]),
    );
    await waitFor(() => {
      expect(server.calls.filter((c) => c.method === "getProject").length).toBeGreaterThan(
        callsBefore.getProject,
      );
      expect(server.calls.filter((c) => c.method === "listProjectMembers").length).toBeGreaterThan(
        callsBefore.listProjectMembers,
      );
      expect(server.calls.filter((c) => c.method === "listIssues").length).toBeGreaterThan(
        callsBefore.listIssues,
      );
      expect(server.calls.filter((c) => c.method === "getMe").length).toBeGreaterThan(callsBefore.getMe);
    });
  });

  test("fails closed for a private project viewer and during a 503 listIssues error with Retry", async () => {
    // 1. Private project viewer: read-only board (no drag, no move menu, no quick-add)
    const viewerServer = newServer();
    viewerServer.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });
    const issue = viewerServer.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected issue #1");
    issue.projectId = "prj_roadmap";
    issue.columnId = "col_prj_roadmap_todo";
    issue.status = "todo";

    const viewerApp = await renderApp({
      path: `${HOME}/projects/prj_roadmap?view=board`,
      signedInAs: "usr_iris",
      server: viewerServer,
    });
    await screen.findByRole("region", { name: "Project board" });
    const card = screen.getByTestId("board-card-1");
    expect(card.getAttribute("data-movable")).toBeNull();
    expect(screen.queryByRole("button", { name: "Move #1" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Move options for #1" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Add task in/ }) === null).toBe(true);
    viewerApp.unmount();

    // 2. Transient 503 on listIssues shows PartError with Retry and unlocks after Retry succeeds
    const errorServer = newServer();
    seedCatalogueBoard(errorServer);
    errorServer.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);

    const errorApp = await renderApp({
      path: `${HOME}/projects/prj_catalogue?view=board`,
      signedInAs: "usr_ana",
      server: errorServer,
    });
    expect(await screen.findByText("The project's tasks could not be loaded")).toBeDefined();
    expect(screen.queryByRole("button", { name: /Add task in/ }) === null).toBe(true);

    await errorApp.user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("region", { name: "Project board" });
    expect(await screen.findByRole("button", { name: "Move #1" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Add task in To do" })).toBeDefined();
  });
});

describe("Global Board (/issues?view=board)", () => {
  test("displays project tasks with custom statuses grouped by stage and omits ColumnAgent buttons", async () => {
    const server = newServer();
    // Add custom status in prj_catalogue with stage "reviewing" and link #1 to it
    server.work.projectStatuses.push({
      id: "col_prj_catalogue_qa",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "QA review",
      stage: "reviewing",
      color: "violet",
      position: 2,
      agentId: null,
    });
    const first = server.work.issues.find((each) => each.number === 1);
    if (first === undefined) throw new Error("Expected issue #1");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_qa";
    first.status = "reviewing";

    const app = await renderApp({ path: `${HOME}/issues?view=board`, signedInAs: "usr_ana", server });

    // Project task #1 with custom columnId must appear in the global "In review" stage column
    const reviewLane = await screen.findByRole("region", { name: /^In review/ });
    expect(within(reviewLane).getByRole("link", { name: "Reprint the spring catalogue" })).toBeDefined();
    // Workspace-global issue #2 remains draggable; project-scoped #1 is non-draggable on global board but peekable
    expect(screen.getByRole("button", { name: "Move #2" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Move #1" }) === null).toBe(true);

    await app.user.click(screen.getByRole("button", { name: "Peek at #1" }));
    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();

    // ColumnAgent buttons are removed from global board headers
    expect(screen.queryByRole("button", { name: /^Agent for / }) === null).toBe(true);
  });
});
