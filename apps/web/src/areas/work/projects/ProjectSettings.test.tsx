import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, renderApp } from "../../../../test/app.tsx";

const HOME = "/workspace/workspace_birchwood";
const AT = "2026-11-14T10:00:00.000Z";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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

async function openSelect(app: App, combobox: HTMLElement) {
  await app.user.click(combobox);
}

async function pickOption(app: App, combobox: HTMLElement, optionName: string | RegExp) {
  await openSelect(app, combobox);
  const option = await screen.findByRole("option", { name: optionName });
  await app.user.click(option);
}

describe("NewProjectDialog and WorkColumn integration", () => {
  test("opens from the Work sidebar + button, enforces D1 visibility defaults, and navigates to the new project", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const app = await renderApp({ path: `${HOME}/issues`, signedInAs: "usr_ana", server });

    const sidebar = await screen.findByRole("complementary", { name: "Workspace sidebar" });
    await app.user.click(within(sidebar).getByRole("button", { name: "New project" }));

    const dialog = await screen.findByRole("dialog", { name: "New project" });
    const visibilitySelect = within(dialog).getByRole("combobox", { name: "Visibility" });
    const sectorSelect = within(dialog).getByRole("combobox", { name: "Sector" });

    // General (no sector): defaults to Workspace, and Sector visibility is disabled.
    expect(visibilitySelect.textContent).toBe("Workspace");
    await openSelect(app, visibilitySelect);
    const disabledSectorOpt = await screen.findByRole("option", { name: "Sector" });
    expect(disabledSectorOpt.hasAttribute("data-disabled")).toBe(true);
    await app.user.keyboard("{Escape}");

    // D1: selecting a sector automatically switches default visibility to Sector.
    await pickOption(app, sectorSelect, "Print room");
    expect(visibilitySelect.textContent).toBe("Sector");

    // Clearing the sector while untouched returns visibility to Workspace.
    await pickOption(app, sectorSelect, "General (no sector)");
    expect(visibilitySelect.textContent).toBe("Workspace");

    // Choosing a sector again sets Sector; manual override to Private is preserved.
    await pickOption(app, sectorSelect, "Print room");
    expect(visibilitySelect.textContent).toBe("Sector");
    await pickOption(app, visibilitySelect, "Private");
    expect(visibilitySelect.textContent).toBe("Private");

    // Fill name, description, color, and default view, then create.
    await app.user.type(within(dialog).getByRole("textbox", { name: /Name/ }), "Summer launch");
    await app.user.type(
      within(dialog).getByRole("textbox", { name: "Description" }),
      "Print and press launch plan.",
    );
    await app.user.click(within(dialog).getByRole("button", { name: "Rose" }));
    await pickOption(app, within(dialog).getByRole("combobox", { name: "Default view" }), "Board");
    await app.user.click(within(dialog).getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await screen.findByRole("heading", { level: 1, name: "Summer launch" });
    const created = server.work.projects.find((project) => project.name === "Summer launch");
    expect(created).toBeDefined();
    expect(created?.sectorId).toBe("sec_print");
    expect(created?.visibility).toBe("private");
    expect(created?.color).toBe("rose");
    expect(created?.defaultView).toBe("board");
    expect(app.address()).toBe(`${HOME}/projects/${created?.id}`);
  });
});

describe("ProjectSettingsDialog", () => {
  test("edits metadata, archives/restores, blocks delete on 409 project.has_items, and deletes empty projects", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const first = server.work.issues.find((issue) => issue.number === 1);
    if (first !== undefined) {
      first.projectId = "prj_catalogue";
      first.columnId = "col_prj_catalogue_todo";
    }

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });

    // D6: workspace project must not call member endpoints.
    expect(server.calls.filter((call) => call.method === "listProjectMembers")).toHaveLength(0);
    expect(within(dialog).queryByRole("heading", { name: "Members" }) === null).toBe(true);

    // Edit metadata.
    const nameInput = within(dialog).getByRole("textbox", { name: /Name/ });
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Spring catalogue 2027");
    await app.user.click(within(dialog).getByRole("button", { name: "Teal" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(server.work.projects.find((p) => p.id === "prj_catalogue")?.name).toBe("Spring catalogue 2027"),
    );
    expect(server.work.projects.find((p) => p.id === "prj_catalogue")?.color).toBe("teal");

    // Archive and restore.
    await app.user.click(within(dialog).getByRole("button", { name: "Archive" }));
    expect(await within(dialog).findByText("This project is archived.")).toBeDefined();
    expect(server.work.projects.find((p) => p.id === "prj_catalogue")?.archivedAt).not.toBeNull();

    await app.user.click(within(dialog).getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(server.work.projects.find((p) => p.id === "prj_catalogue")?.archivedAt).toBeNull(),
    );

    // Deleting while task #1 is linked fails cleanly with 409 project.has_items.
    await app.user.click(within(dialog).getByRole("button", { name: "Delete project" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
    expect(
      await within(dialog).findByText(
        "This project still has linked tasks or files. Move or remove them first, or archive the project instead.",
      ),
    ).toBeDefined();
    expect(server.work.projects.some((p) => p.id === "prj_catalogue")).toBe(true);

    // Unlink task #1 and delete again: removes project and navigates to /issues.
    if (first !== undefined) first.projectId = null;
    await app.user.click(within(dialog).getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(app.address()).toBe(`${HOME}/issues`));
    expect(server.work.projects.some((p) => p.id === "prj_catalogue")).toBe(false);
  });

  test("handles workspace -> private transition (D5/D6), member management with editor default (D2), and 409 project.last_manager", async () => {
    const server = withSectors([{ id: "sec_print", name: "Print room" }]);
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });

    // Before saving as private, no member calls are made.
    expect(server.calls.filter((call) => call.method === "listProjectMembers")).toHaveLength(0);

    // Switch visibility to Private: shows D5/D6 notice before saving, including admin/owner access (S6).
    await pickOption(app, within(dialog).getByRole("combobox", { name: "Visibility" }), "Private");
    expect(
      within(dialog).getByText(
        "Changing to private makes you the initial manager and removes other members' access. Workspace admins and owners keep full management access, and you can add other members right after saving.",
      ),
    ).toBeDefined();

    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    // After saving, Members section appears with Ana as manager.
    const membersList = await within(dialog).findByRole("list", { name: "Members" });
    expect(within(membersList).getByText("Ana Beatriz Souza")).toBeDefined();

    // Trying to remove the sole manager shows 409 project.last_manager without breaking state.
    await app.user.click(within(membersList).getByRole("button", { name: "Remove Ana Beatriz Souza" }));
    expect(await within(dialog).findByText("A private project needs at least one manager.")).toBeDefined();

    // D2: add-member role selector defaults to Editor.
    const addForm = within(dialog).getByRole("form", { name: "Add member" });
    expect(within(addForm).getByRole("combobox", { name: "Role" }).textContent).toBe("Editor");

    await pickOption(app, within(addForm).getByRole("combobox", { name: "Person" }), /Jonas/);
    await app.user.click(within(addForm).getByRole("button", { name: "Add member" }));

    await waitFor(() => expect(within(membersList).getByText(/Jonas/)).toBeDefined());
    expect(
      server.work.projectMembers.find((m) => m.projectId === "prj_catalogue" && m.userId === "usr_jonas")
        ?.role,
    ).toBe("editor");

    // Change Jonas's role from Editor to Viewer.
    const jonasRole = within(membersList).getByRole("combobox", { name: /Role of Jonas/ });
    await pickOption(app, jonasRole, "Viewer");
    await waitFor(() =>
      expect(
        server.work.projectMembers.find((m) => m.projectId === "prj_catalogue" && m.userId === "usr_jonas")
          ?.role,
      ).toBe("viewer"),
    );

    // Remove Jonas.
    await app.user.click(within(membersList).getByRole("button", { name: /Remove Jonas/ }));
    await waitFor(() => expect(within(membersList).queryByText(/Jonas/) === null).toBe(true));
  });

  test("hides management buttons in ProjectShell for a private project viewer (D3)", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });

    await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    await waitFor(() => expect(server.calls.some((call) => call.method === "listProjectMembers")).toBe(true));
    expect(screen.queryByRole("button", { name: "Settings" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Statuses" }) === null).toBe(true);
  });

  test("gates the add-member form until listProjectMembers succeeds and hides it on 403 error (S1)", async () => {
    const server = newServer();
    const holdMembers = deferred();
    const baseFetch = server.fetch.bind(server);
    let gateNextMembers = true;
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        if (
          parsed.pathname.endsWith("/projects/prj_roadmap/members") &&
          (init?.method ?? "GET") === "GET" &&
          gateNextMembers
        ) {
          gateNextMembers = false;
          await holdMembers.promise;
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });

    // While listProjectMembers is loading, Add member form must not render.
    expect(within(dialog).queryByRole("form", { name: "Add member" }) === null).toBe(true);
    holdMembers.resolve();

    // Once both queries succeed, Add member appears and omits already-enrolled manager Ana.
    const addForm = await within(dialog).findByRole("form", { name: "Add member" });
    await openSelect(app, within(addForm).getByRole("combobox", { name: "Person" }));
    expect(screen.queryByRole("option", { name: /Ana Beatriz Souza/ }) === null).toBe(true);
    await app.user.keyboard("{Escape}");
    app.unmount();

    // When listProjectMembers fails with 403, show error state and never render Add member.
    const serverErr = newServer();
    serverErr.force("listProjectMembers", { kind: "error", status: 403, code: "forbidden" }, 4);
    const appErr = await renderApp({
      path: `${HOME}/projects/prj_roadmap`,
      signedInAs: "usr_ana",
      server: serverErr,
    });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await appErr.user.click(screen.getByRole("button", { name: "Settings" }));
    const errDialog = await screen.findByRole("dialog", { name: "Project settings" });
    expect(await within(errDialog).findByText("The project's members could not be loaded")).toBeDefined();
    expect(within(errDialog).queryByRole("form", { name: "Add member" }) === null).toBe(true);
  });

  test("blocks inviting while cached listProjectMembers is revalidating and removes newly enrolled members once fresh (S1)", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    await within(dialog).findByRole("form", { name: "Add member" });

    // Enroll Jonas on the server while holding the revalidation triggered by project.updated.
    const membersGate = server.hold("listProjectMembers");
    await act(async () => {
      server.work.projectMembers.push({
        workspaceId: "workspace_birchwood",
        projectId: "prj_roadmap",
        userId: "usr_jonas",
        role: "manager",
        createdAt: AT,
      });
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });

    // While listProjectMembers is revalidating (isFetching), the invite form must be blocked/hidden.
    await waitFor(() =>
      expect(within(dialog).queryByRole("form", { name: "Add member" }) === null).toBe(true),
    );

    membersGate.release();
    const freshAddForm = await within(dialog).findByRole("form", { name: "Add member" });
    const membersList = within(dialog).getByRole("list", { name: "Members" });
    expect(within(membersList).getByText(/Jonas/)).toBeDefined();

    await openSelect(app, within(freshAddForm).getByRole("combobox", { name: "Person" }));
    expect(screen.queryByRole("option", { name: /Jonas/ }) === null).toBe(true);
    await app.user.keyboard("{Escape}");
  });

  test("hides Retry on a failed listProjectMembers while leaving private so no extra member refetch can fire (S2)", async () => {
    const server = newServer();
    server.force("listProjectMembers", { kind: "error", status: 403, code: "forbidden" }, 4);
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    expect(await within(dialog).findByText("The project's members could not be loaded")).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeDefined();

    const memberCallsBefore = server.calls.filter((call) => call.method === "listProjectMembers").length;
    const patchGate = server.hold("updateProject");
    await pickOption(app, within(dialog).getByRole("combobox", { name: "Visibility" }), "Workspace");
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    // While leaving private, Retry must disappear and zero extra listProjectMembers calls may fire.
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Retry" }) === null).toBe(true));
    expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBe(
      memberCallsBefore,
    );

    patchGate.release();
    await waitFor(() =>
      expect(within(dialog).queryByRole("heading", { name: "Members" }) === null).toBe(true),
    );
    expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBe(
      memberCallsBefore,
    );
  });

  test("updates untouched visibility on remote project.updated without showing a false private notice or reverting it on save (S8)", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    const nameInput = within(dialog).getByRole("textbox", { name: /Name/ }) as HTMLInputElement;
    const visibilitySelect = within(dialog).getByRole("combobox", { name: "Visibility" });
    expect(visibilitySelect.textContent).toBe("Private");

    // Edit only the name, leaving visibility untouched.
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Q4 roadmap renamed");

    // Another user switches the project to workspace on the server.
    await act(async () => {
      const target = server.work.projects.find((p) => p.id === "prj_roadmap");
      if (target !== undefined) target.visibility = "workspace";
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });

    // Untouched visibility updates to Workspace, edited name stays intact, and no false private notice renders.
    await waitFor(() => expect(visibilitySelect.textContent).toBe("Workspace"));
    expect(nameInput.value).toBe("Q4 roadmap renamed");
    expect(within(dialog).queryByText(/Changing to private/) === null).toBe(true);

    // Saving sends only the edited name and never reverts visibility back to private.
    const updateCallsBefore = server.calls.filter((call) => call.method === "updateProject").length;
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "updateProject").length).toBe(
        updateCallsBefore + 1,
      ),
    );
    const lastUpdate = server.calls.filter((call) => call.method === "updateProject").at(-1);
    expect(lastUpdate?.params.name).toBe("Q4 roadmap renamed");
    expect(lastUpdate?.params.visibility).toBeUndefined();
    expect(server.work.projects.find((p) => p.id === "prj_roadmap")?.visibility).toBe("workspace");
    expect(server.work.projects.find((p) => p.id === "prj_roadmap")?.name).toBe("Q4 roadmap renamed");
  });

  test("blocks saving instead of widening to workspace when remote project.updated clears the sector while Sector visibility is drafted (S8)", async () => {
    const server = newServer();
    const target = server.work.projects.find((p) => p.id === "prj_roadmap");
    if (target !== undefined) target.sectorId = "sec_eng";

    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    const nameInput = within(dialog).getByRole("textbox", { name: /Name/ }) as HTMLInputElement;
    const visibilitySelect = within(dialog).getByRole("combobox", { name: "Visibility" });
    const saveButton = within(dialog).getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Q4 roadmap sector draft");
    await app.user.click(visibilitySelect);
    await app.user.click(await screen.findByRole("option", { name: "Sector" }));
    expect(visibilitySelect.textContent).toBe("Sector");
    expect(saveButton.disabled).toBe(false);

    // Remotely clear only sectorId while keeping visibility private.
    await act(async () => {
      const live = server.work.projects.find((p) => p.id === "prj_roadmap");
      if (live !== undefined) live.sectorId = null;
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_roadmap" });
    });

    // Visibility must NOT widen silently to Workspace; save must be blocked with a clear warning.
    await waitFor(() =>
      expect(within(dialog).getByText(/Sector visibility requires an assigned sector/)).toBeDefined(),
    );
    expect(visibilitySelect.textContent).toBe("Sector");
    expect(saveButton.disabled).toBe(true);

    const updateCallsBefore = server.calls.filter((call) => call.method === "updateProject").length;
    await app.user.click(saveButton);
    expect(server.calls.filter((call) => call.method === "updateProject").length).toBe(updateCallsBefore);
    expect(server.work.projects.find((p) => p.id === "prj_roadmap")?.visibility).toBe("private");

    // Choosing Private explicitly unblocks saving without widening access.
    await app.user.click(visibilitySelect);
    await app.user.click(await screen.findByRole("option", { name: "Private" }));
    expect(saveButton.disabled).toBe(false);
    await app.user.click(saveButton);

    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "updateProject").length).toBe(
        updateCallsBefore + 1,
      ),
    );
    const lastUpdate = server.calls.filter((call) => call.method === "updateProject").at(-1);
    expect(lastUpdate?.params.name).toBe("Q4 roadmap sector draft");
    expect(lastUpdate?.params.visibility).toBeUndefined();
    expect(server.work.projects.find((p) => p.id === "prj_roadmap")?.visibility).toBe("private");
  });

  test("suspends member queries and actions while leaving private even when getProject is delayed, and re-enables on error (S2)", async () => {
    const server = newServer();
    server.work.projectMembers.push({
      workspaceId: "workspace_birchwood",
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "manager",
      createdAt: AT,
    });

    // Signed in as non-admin manager Iris so both ProjectShell and ProjectSettingsDialog observe members.
    const app = await renderApp({ path: `${HOME}/projects/prj_roadmap`, signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Q4 roadmap" });
    await app.user.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    const membersList = await within(dialog).findByRole("list", { name: "Members" });
    expect(within(membersList).getByText("Ana Beatriz Souza")).toBeDefined();

    // First verify failure re-enables member actions.
    server.force("updateProject", { kind: "error", status: 500, code: "internal" }, 1);
    await pickOption(app, within(dialog).getByRole("combobox", { name: "Visibility" }), "Workspace");
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByText("The server ran into a problem. Try again.")).toBeDefined();
    expect(
      (within(membersList).getByRole("button", { name: "Remove Ana Beatriz Souza" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    // Now leave private with PATCH and background getProject held: Remove disables and zero extra member calls fire.
    const memberCallsBefore = server.calls.filter((call) => call.method === "listProjectMembers").length;
    const patchGate = server.hold("updateProject");
    const getGate = server.hold("getProject");
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(
        (within(membersList).getByRole("button", { name: "Remove Ana Beatriz Souza" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );
    expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBe(
      memberCallsBefore,
    );

    patchGate.release();
    await waitFor(() =>
      expect(within(dialog).queryByRole("heading", { name: "Members" }) === null).toBe(true),
    );
    expect(dialog.isConnected).toBe(true);
    expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBe(
      memberCallsBefore,
    );

    getGate.release();
    await waitFor(() =>
      expect(within(dialog).queryByRole("heading", { name: "Members" }) === null).toBe(true),
    );
    expect(server.calls.filter((call) => call.method === "listProjectMembers").length).toBe(
      memberCallsBefore,
    );
  });

  test("preserves unsaved metadata edits when background project.updated arrives (S3)", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });

    const nameInput = within(dialog).getByRole("textbox", { name: /Name/ }) as HTMLInputElement;
    await app.user.clear(nameInput);
    await app.user.type(nameInput, "Draft name in progress");
    expect(nameInput.value).toBe("Draft name in progress");

    const getCallsBefore = server.calls.filter((call) => call.method === "getProject").length;
    await act(async () => {
      const target = server.work.projects.find((p) => p.id === "prj_catalogue");
      if (target !== undefined) target.updatedAt = "2026-11-15T12:00:00.000Z";
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_catalogue" });
    });

    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "getProject").length).toBeGreaterThan(
        getCallsBefore,
      ),
    );
    expect(nameInput.value).toBe("Draft name in progress");
    expect((within(dialog).getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("navigates to /issues on delete even when project.deleted unmounts the dialog before 204 and listProjects is delayed (S4)", async () => {
    const server = newServer();
    const holdDeleteResponse = deferred();
    const holdListProjects = deferred();
    let delayListProjects = false;
    const baseFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const send = baseFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "http://vanr.test");
        const method = init?.method ?? "GET";
        if (parsed.pathname.endsWith("/projects") && method === "GET" && delayListProjects) {
          await holdListProjects.promise;
        }
        if (parsed.pathname.endsWith("/projects/prj_catalogue") && method === "DELETE") {
          delayListProjects = true;
          // Execute delete (emitting project.deleted -> getProject 404 -> unmounts dialog), then hold 204.
          const response = await send(url, init);
          await holdDeleteResponse.promise;
          return response;
        }
        return send(url, init);
      };
    };

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Project settings" });
    await app.user.click(within(dialog).getByRole("button", { name: "Delete project" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Delete permanently" }));

    // Realtime project.deleted triggers 404 and unmounts the dialog before the 204 response resolves.
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

    // Resolve the 204 while listProjects refetch is still blocked: must still navigate to /issues immediately.
    holdDeleteResponse.resolve();
    await waitFor(() => expect(app.address()).toBe(`${HOME}/issues`));

    const sidebar = await screen.findByRole("complementary", { name: "Workspace sidebar" });
    expect(within(sidebar).queryByRole("link", { name: /Spring catalogue/ }) === null).toBe(true);
    holdListProjects.resolve();
  });
});

describe("StatusManagerDialog", () => {
  test("creates, renames, recolors, and reorders custom project statuses", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Statuses" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage statuses" });

    // Create a new status "Approval" in stage "In review" with color "Violet".
    const addForm = within(dialog).getByRole("form", { name: "Add status" });
    await app.user.type(within(addForm).getByRole("textbox", { name: "Status name" }), "Approval");
    await pickOption(app, within(addForm).getByRole("combobox", { name: "Stage" }), "In review");
    await pickOption(app, within(addForm).getByRole("combobox", { name: "Color" }), "Violet");
    await app.user.click(within(addForm).getByRole("button", { name: "Add status" }));

    const approvalInput = await within(dialog).findByRole("textbox", { name: "Name of Approval" });
    expect((approvalInput as HTMLInputElement).value).toBe("Approval");

    // Rename "Approval" to "Client approval" and change its color to "Rose".
    await app.user.clear(approvalInput);
    await app.user.type(approvalInput, "Client approval{Enter}");
    await within(dialog).findByRole("textbox", { name: "Name of Client approval" });

    await pickOption(app, within(dialog).getByRole("combobox", { name: "Color of Client approval" }), "Rose");
    await waitFor(() =>
      expect(
        server.work.projectStatuses.find(
          (st) => st.projectId === "prj_catalogue" && st.name === "Client approval",
        )?.color,
      ).toBe("rose"),
    );

    // Reorder: move "Client approval" up ahead of "In review" within the reviewing stage, then back down.
    const approvalStatus = server.work.projectStatuses.find(
      (st) => st.projectId === "prj_catalogue" && st.name === "Client approval",
    );
    const inReviewStatus = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_reviewing");
    expect(approvalStatus).toBeDefined();
    expect(inReviewStatus).toBeDefined();
    expect((approvalStatus?.position ?? 0) > (inReviewStatus?.position ?? 0)).toBe(true);

    await app.user.click(within(dialog).getByRole("button", { name: "Move Client approval up" }));
    await waitFor(() => {
      const updatedApproval = server.work.projectStatuses.find((st) => st.id === approvalStatus?.id);
      const updatedReview = server.work.projectStatuses.find((st) => st.id === inReviewStatus?.id);
      expect((updatedApproval?.position ?? 99) < (updatedReview?.position ?? 0)).toBe(true);
    });

    await app.user.click(within(dialog).getByRole("button", { name: "Move Client approval down" }));
    await waitFor(() => {
      const updatedApproval = server.work.projectStatuses.find((st) => st.id === approvalStatus?.id);
      const updatedReview = server.work.projectStatuses.find((st) => st.id === inReviewStatus?.id);
      expect((updatedApproval?.position ?? 0) > (updatedReview?.position ?? 99)).toBe(true);
    });
  });

  test("deletes a status reassigning tasks via moveTo and surfaces 409 issue.column_last_of_stage", async () => {
    const server = newServer();
    server.work.projectStatuses.push({
      id: "col_prj_catalogue_approval",
      workspaceId: "workspace_birchwood",
      projectId: "prj_catalogue",
      name: "Approval",
      stage: "reviewing",
      color: "violet",
      position: 3,
      agentId: null,
    });
    const done = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_done");
    const canceled = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_canceled");
    if (done !== undefined) done.position = 4;
    if (canceled !== undefined) canceled.position = 5;

    const issue = server.work.issues.find((each) => each.number === 1);
    if (issue === undefined) throw new Error("Expected seeded issue #1");
    issue.projectId = "prj_catalogue";
    issue.columnId = "col_prj_catalogue_reviewing";
    issue.status = "reviewing";

    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Statuses" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage statuses" });

    // Attempting to delete "To do" (sole status of stage todo) shows 409 issue.column_last_of_stage.
    await app.user.click(within(dialog).getByRole("button", { name: "Delete To do" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Confirm delete" }));
    expect(await within(dialog).findByText("Each stage keeps at least one status.")).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // Delete "In review" (which holds issue #1) moving existing tasks to "Approval".
    await app.user.click(within(dialog).getByRole("button", { name: "Delete In review" }));
    const moveToSelect = within(dialog).getByRole("combobox", { name: "Move existing tasks to" });
    expect(moveToSelect.textContent).toBe("Approval");
    await app.user.click(within(dialog).getByRole("button", { name: "Confirm delete" }));

    await waitFor(() =>
      expect(within(dialog).queryByRole("textbox", { name: "Name of In review" }) === null).toBe(true),
    );
    expect(server.work.issues.find((each) => each.number === 1)?.columnId).toBe("col_prj_catalogue_approval");
  });

  test("reverts the status name input when rename fails with 403 (S5)", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    await app.user.click(screen.getByRole("button", { name: "Statuses" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage statuses" });

    server.force("updateProjectStatus", { kind: "error", status: 403, code: "forbidden" }, 1);
    const todoInput = within(dialog).getByRole("textbox", { name: "Name of To do" }) as HTMLInputElement;
    await app.user.clear(todoInput);
    await app.user.type(todoInput, "Denied rename{Enter}");

    expect(await within(dialog).findByText("You don't have permission to do that.")).toBeDefined();
    await waitFor(() => expect(todoInput.value).toBe("To do"));
  });
});

describe("dialog focus restoration (S7)", () => {
  test("restores focus to opener buttons on Cancel and Escape for all three project dialogs", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/projects/prj_catalogue`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });

    // NewProjectDialog via WorkColumn + button (Escape and Cancel).
    const sidebar = await screen.findByRole("complementary", { name: "Workspace sidebar" });
    const newProjectBtn = within(sidebar).getByRole("button", { name: "New project" });
    await app.user.click(newProjectBtn);
    await screen.findByRole("dialog", { name: "New project" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(newProjectBtn));

    await app.user.click(newProjectBtn);
    const newDialog = await screen.findByRole("dialog", { name: "New project" });
    await app.user.click(within(newDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(newProjectBtn));

    // StatusManagerDialog via ProjectShell Statuses button (Escape).
    const statusesBtn = screen.getByRole("button", { name: "Statuses" });
    await app.user.click(statusesBtn);
    await screen.findByRole("dialog", { name: "Manage statuses" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(statusesBtn));

    // ProjectSettingsDialog via ProjectShell Settings button (Close).
    const settingsBtn = screen.getByRole("button", { name: "Settings" });
    await app.user.click(settingsBtn);
    const settingsDialog = await screen.findByRole("dialog", { name: "Project settings" });
    const closeButtons = within(settingsDialog).getAllByRole("button", { name: "Close" });
    await app.user.click(closeButtons[closeButtons.length - 1] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(settingsBtn));
  });
});
