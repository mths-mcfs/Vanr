import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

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

describe("ProjectShell", () => {
  test("renders the project heading, document title, sector badge, open count, statuses and tasks", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    const third = server.work.issues.find((issue) => issue.number === 3);
    if (first !== undefined) {
      first.projectId = "prj_catalogue";
      first.columnId = "col_prj_catalogue_todo";
    }
    if (second !== undefined) {
      second.projectId = "prj_catalogue";
      second.columnId = "col_prj_catalogue_in_progress";
    }
    if (third !== undefined) {
      third.projectId = "prj_catalogue";
      third.columnId = "col_prj_catalogue_done";
    }

    await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });

    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(document.title).toBe("Spring catalogue | Birchwood Labs | Vanr");
    expect(screen.getByText("Print proofs, paper stock and press schedule.")).toBeDefined();
    expect(await screen.findByRole("link", { name: "Print room" })).toBeDefined();
    expect(screen.getByText("Workspace")).toBeDefined();
    expect(screen.getByText("2 open")).toBeDefined();

    // Only mounted views appear in the view switcher: no dead/empty tabs.
    const tabs = within(screen.getByRole("tablist", { name: "Project views" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["List", "Board", "Calendar", "Timeline"]);

    const statuses = screen.getByRole("list", { name: "Statuses" });
    expect(within(statuses).getByText("To do")).toBeDefined();
    expect(within(statuses).getByText("In progress")).toBeDefined();
    expect(within(statuses).getByText("Done")).toBeDefined();
    expect(screen.getByRole("button", { name: /#1 Reprint the spring catalogue/ })).toBeDefined();
    expect(screen.getByRole("button", { name: /#2 Draft the release notes/ })).toBeDefined();
  });

  test("renders a clean 404 with h1 and title for an invisible private project or unknown id", async () => {
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris" });
    expect(await screen.findByText("This project isn't here")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Project" })).toBeDefined();
    expect(document.title).toBe("Project | Birchwood Labs | Vanr");
    expect(screen.getByRole("link", { name: "All issues" }).getAttribute("href")).toBe(`${HOME}/issues`);
    app.unmount();

    await renderApp({ path: `${HOME}/projects/prj_does_not_exist`, signedInAs: "usr_ana" });
    expect(await screen.findByText("This project isn't here")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Project" })).toBeDefined();
  });

  test("clears a loaded project immediately on 404 and keeps cached data hidden on a later 500", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    expect(document.title).toBe("Q4 roadmap | Birchwood Labs | Vanr");
    expect(screen.getByText("Private")).toBeDefined();

    await act(async () => {
      server.work.projectMembers = server.work.projectMembers.filter(
        (member) => !(member.projectId === "prj_roadmap" && member.userId === "usr_iris"),
      );
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getProject"),
      });
    });

    expect(await screen.findByText("This project isn't here")).toBeDefined();
    expect(document.title).toBe("Project | Birchwood Labs | Vanr");
    expect(screen.queryByRole("heading", { level: 1, name: "Q4 roadmap" }) === null).toBe(true);

    // A later 500 must render the error state and never resurrect stale cached project data.
    const issueCallsBefore = server.calls.filter((call) => call.method === "listIssues").length;
    server.force("getProject", { kind: "error", status: 500, code: "internal" }, 4);
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getProject"),
      });
    });

    expect(await screen.findByText("This project could not be loaded")).toBeDefined();
    expect(document.title).toBe("Project | Birchwood Labs | Vanr");
    expect(screen.queryByRole("heading", { level: 1, name: "Q4 roadmap" }) === null).toBe(true);
    expect(server.calls.filter((call) => call.method === "listIssues").length).toBe(issueCallsBefore);
  });

  test("updates the header open count in real time when issue.updated moves a task to Done", async () => {
    const server = newServer();
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";

    await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(screen.getByText("1 open")).toBeDefined();

    await act(async () => {
      first.columnId = "col_prj_catalogue_done";
      first.status = "done";
      server.emit("workspace_birchwood", { type: "issue.updated", issueId: first.id });
    });

    expect(await screen.findByText("0 open")).toBeDefined();
  });

  test("warns instead of claiming empty when workspace issue list is truncated past 1,000 tasks", async () => {
    const server = newServer();
    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    if (first === undefined || second === undefined) throw new Error("Expected seeded issues");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";

    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        const parsed = new URL(url, "http://vanr.test");
        if (parsed.pathname.endsWith("/issues") && response.ok) {
          const payload = (await response.json()) as { issues: (typeof second)[] };
          const template = payload.issues.find((each) => each.number === 2) ?? payload.issues[0];
          if (template !== undefined) {
            const filler = Array.from({ length: 1_000 }, (_, index) => ({
              ...template,
              id: `iss_fill_${index}`,
              number: 2000 + index,
              projectId: null,
            }));
            return Response.json({ issues: filler });
          }
        }
        return response;
      };
    };

    await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(screen.getByText("1 open")).toBeDefined();
    expect(await screen.findByText("Showing an incomplete task preview")).toBeDefined();
    expect(screen.getByText(/Only the first 1,000 workspace tasks were loaded/)).toBeDefined();
    expect(screen.queryByText("No tasks in this project yet") === null).toBe(true);
  });

  test("shows a generic incomplete preview notice when openIssueCount > 0 with fewer than 1,000 tasks returned", async () => {
    const server = newServer();
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first === undefined) throw new Error("Expected seeded issue #1");
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";

    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        const parsed = new URL(url, "http://vanr.test");
        if (parsed.pathname.endsWith("/issues") && response.ok) {
          const payload = (await response.json()) as { issues: (typeof first)[] };
          return Response.json({ issues: payload.issues.filter((each) => each.number !== 1) });
        }
        return response;
      };
    };

    await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
    expect(
      await screen.findByText("Some tasks in this project are not shown in this preview yet."),
    ).toBeDefined();
    expect(screen.queryByText(/Only the first 1,000 workspace tasks were loaded/) === null).toBe(true);
    expect(screen.queryByText("No tasks in this project yet") === null).toBe(true);
  });
});

describe("Work sidebar Spaces & Projects tree", () => {
  test("groups projects under expandable sector spaces and General, with open counts, lock icon and direct Assignments link", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    if (first !== undefined) {
      first.projectId = "prj_catalogue";
      first.columnId = "col_prj_catalogue_todo";
    }
    if (second !== undefined) {
      second.projectId = "prj_catalogue";
      second.columnId = "col_prj_catalogue_in_progress";
    }

    const app = await renderApp({ path: `${HOME}/issues`, signedInAs: "usr_ana", server });
    const sidebar = await screen.findByRole("complementary", { name: "Workspace sidebar" });
    const spaces = await within(sidebar).findByRole("region", { name: "Spaces & Projects" });

    const catalogue = await within(spaces).findByRole("link", { name: /Spring catalogue/ });
    expect(catalogue.getAttribute("href")).toBe(`${HOME}/projects/prj_catalogue`);
    expect(within(catalogue).getByText("2")).toBeDefined();

    const roadmap = within(spaces).getByRole("link", { name: /Q4 roadmap/ });
    expect(roadmap.getAttribute("href")).toBe(`${HOME}/projects/prj_roadmap`);
    expect(within(roadmap).getByRole("img", { name: "Private project" })).toBeDefined();

    // Assignments stays directly visible and clickable at the foot of the Work column.
    const assignments = within(sidebar).getByRole("link", { name: "Assignments" });
    expect(assignments.getAttribute("href")).toBe(`${HOME}/assignments`);

    // Collapsing a sector space hides its projects while keeping General and Assignments intact.
    const togglePrint = within(spaces).getByRole("button", { name: "Collapse Print room" });
    expect(togglePrint.getAttribute("aria-expanded")).toBe("true");
    await app.user.click(togglePrint);
    expect(
      within(spaces).getByRole("button", { name: "Expand Print room" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(within(spaces).queryByRole("link", { name: /Spring catalogue/ }) === null).toBe(true);
    expect(within(spaces).getByRole("link", { name: /Q4 roadmap/ })).toBeDefined();
    expect(within(sidebar).getByRole("link", { name: "Assignments" })).toBeDefined();

    // Expanding brings the sector's projects back.
    await app.user.click(within(spaces).getByRole("button", { name: "Expand Print room" }));
    expect(within(spaces).getByRole("link", { name: /Spring catalogue/ })).toBeDefined();
  });
});

describe("shared TaskPeek", () => {
  test("opens from ProjectShell and immediately clears cached data on 404 revocation", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue !== undefined) {
      issue.projectId = "prj_catalogue";
      issue.columnId = "col_prj_catalogue_todo";
    }

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_iris", server });
    const row = await screen.findByRole("button", { name: /#1 Reprint the spring catalogue/ });
    await app.user.click(row);

    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue?task=1`);

    // Revoke access to the task while React Query still holds its cached data.
    await act(async () => {
      server.state.channels.push({
        id: "ch_secret",
        workspaceId: "workspace_birchwood",
        name: "secret",
        topic: "",
        isGeneral: false,
        visibility: "private",
        budgetPerMonthUsd: null,
        createdAt: AT,
        memberIds: ["usr_ana"],
      });
      if (issue !== undefined) issue.channelId = "ch_secret";
      await app.runtime.queryClient.invalidateQueries();
    });

    await waitFor(() => expect(within(peek).getByText("This issue isn't here")).toBeDefined());
    expect(
      within(peek).queryByRole("heading", { level: 2, name: "Reprint the spring catalogue" }) === null,
    ).toBe(true);
    expect(within(peek).queryByText(/paper stock changed/) === null).toBe(true);

    // Closing the 404 peek clears the task parameter from the URL.
    await app.user.click(within(peek).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Issue open on the side" }) === null).toBe(true),
    );
    expect(app.address()).toBe(`${HOME}/projects/prj_catalogue`);
  });

  test("shared TaskPeek in Issues also discards cached data on 404 revocation", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/issues?view=board`, signedInAs: "usr_iris", server });
    await app.user.click(await screen.findByRole("button", { name: "Peek at #1" }));

    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    expect(
      await within(peek).findByRole("heading", { level: 2, name: "Reprint the spring catalogue" }),
    ).toBeDefined();

    await act(async () => {
      server.state.channels.push({
        id: "ch_secret",
        workspaceId: "workspace_birchwood",
        name: "secret",
        topic: "",
        isGeneral: false,
        visibility: "private",
        budgetPerMonthUsd: null,
        createdAt: AT,
        memberIds: ["usr_ana"],
      });
      const issue = server.work.issues.find((each) => each.number === 1);
      if (issue !== undefined) issue.channelId = "ch_secret";
      // Refetch getIssueBySeq while the board still holds #1 open in the peek.
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getIssueBySeq"),
      });
    });

    await waitFor(() => expect(within(peek).getByText("This issue isn't here")).toBeDefined());
    expect(
      within(peek).queryByRole("heading", { level: 2, name: "Reprint the spring catalogue" }) === null,
    ).toBe(true);
    expect(within(peek).queryByText(/paper stock changed/) === null).toBe(true);
  });

  test("shows project statuses in TaskPeek and updates the task to another project status", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected seeded issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_todo";

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: /#1 Reprint the spring catalogue/ }));

    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    const statusSelect = await within(peek).findByRole("combobox", { name: "Column" });
    expect(statusSelect.textContent).toBe("To do");

    await act(async () => {
      statusSelect.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const inProgress = await screen.findByRole("option", { name: "In progress" });
    await app.user.click(inProgress);

    await waitFor(() => {
      expect(server.work.issues.find((each) => each.number === 1)?.columnId).toBe(
        "col_prj_catalogue_in_progress",
      );
    });
    expect((await within(peek).findByRole("combobox", { name: "Column" })).textContent).toBe("In progress");
  });

  test("resolves the task's own project statuses when peeked from another project's URL", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    const catalogueTodo = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_todo");
    const catalogueInProgress = server.work.projectStatuses.find(
      (st) => st.id === "col_prj_catalogue_in_progress",
    );
    if (issue === undefined || catalogueTodo === undefined || catalogueInProgress === undefined) {
      throw new Error("Expected seeded catalogue issue and statuses");
    }
    catalogueTodo.name = "Catalogue backlog";
    catalogueInProgress.name = "Catalogue active";
    issue.projectId = "prj_catalogue";
    issue.columnId = catalogueTodo.id;

    // Open prj_roadmap while peeking task #1 which belongs to prj_catalogue.
    const app = await renderApp({
      path: `${HOME}/projects/prj_roadmap?task=1`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    const peek = await screen.findByRole("complementary", { name: "Issue open on the side" });
    const statusSelect = await within(peek).findByRole("combobox", { name: "Column" });
    expect(statusSelect.textContent).toBe("Catalogue backlog");

    await act(async () => {
      statusSelect.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await app.user.click(await screen.findByRole("option", { name: "Catalogue active" }));

    await waitFor(() => {
      expect(server.work.issues.find((each) => each.number === 1)?.columnId).toBe(catalogueInProgress.id);
    });
  });

  test("shows a read-only stage instead of a broken status selector when getIssueBySeq omits projectId for a project task", async () => {
    const server = newServer();
    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected seeded issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_in_progress";
    issue.status = "in_progress";

    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const response = await send(url, init);
        const parsed = new URL(url, "http://vanr.test");
        if (parsed.pathname.endsWith("/issues/seq/1") && response.ok) {
          const body = (await response.json()) as Record<string, unknown>;
          delete body.projectId;
          return Response.json(body);
        }
        return response;
      };
    };

    await renderApp({ path: `${HOME}/issues/1`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect(await screen.findByText("In progress")).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Column" }) === null).toBe(true);
  });
});
