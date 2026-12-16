// A file open over the Drive: its content and history, older versions, a new version uploaded in parts,
// a document edited while someone else saved, the trash and the restore.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { uploaded } from "../../../../dev/fake-files.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/files";
const dialog = (name: string) => screen.findByRole("dialog", { name });

describe("a file's preview", () => {
  test("shows the content, the version, who made it and the history; an older version opens by its number", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_plan`, signedInAs: "usr_ana" });
    const open = await dialog("Release plan");
    expect(within(open).getByText(/Ship the press calendar in March/)).toBeDefined();
    expect(within(open).getByTestId("files-version").textContent).toBe("Version 2 of 2");
    const about = within(open).getByRole("list", { name: "About this file" });
    expect(about.textContent).toContain("KindDocument");
    expect(about.textContent).toContain("Made byAna Beatriz Souza, 6 days ago");
    expect(about.textContent).toContain("Last changed byAna Beatriz Souza, 2 days ago");
    expect(about.textContent).toContain("WhereOnly in Files");
    const history = within(open).getByRole("list", { name: "History" });
    expect(
      within(history)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "Version 2Ana Beatriz Souza, 2 days agoMoved to MarchShown",
      "Version 1Ana Beatriz Souza, 6 days ago",
    ]);
    await app.user.click(within(history).getByRole("button", { name: /^Version 1/ }));
    await waitFor(() => expect(within(open).getByTestId("files-version").textContent).toBe("Version 1 of 2"));
    expect(app.address()).toBe(`${PATH}?file=fil_plan&v=1`);
    expect(within(open).queryByRole("button", { name: "Edit" }) === null).toBe(true);
    await app.user.click(within(open).getByRole("button", { name: "Show the latest version" }));
    await waitFor(() => expect(within(open).getByTestId("files-version").textContent).toBe("Version 2 of 2"));
  });

  test("a new version of an uploaded file goes up in parts and becomes the one shown", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const app = await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana", server });
    const open = await dialog("field-notes.txt");
    expect(within(open).getByText("Ink drying times by paper weight.")).toBeDefined();
    const about = within(open).getByRole("list", { name: "About this file" });
    expect(about.textContent).toContain("Size2 kB, text/plain");
    expect(about.textContent).toContain("Where#design");
    await app.user.upload(
      within(open).getByTestId("files-new-version"),
      new File([new Uint8Array(9)], "field-notes.txt", { type: "text/plain" }),
    );
    await waitFor(() => expect(within(open).getByTestId("files-version").textContent).toBe("Version 2 of 2"));
    expect(within(within(open).getByRole("list", { name: "History" })).getAllByRole("listitem")).toHaveLength(
      2,
    );
    expect(server.calls.filter((call) => call.method === "replaceFileUpload")).toHaveLength(3);
    const start = server.calls.find((call) => call.method === "createFileUpload");
    expect(start?.params).toMatchObject({ fileId: "fil_notes", parentVersion: 1 });
  });

  test("editing a document someone saved meanwhile: the text stays and can be saved over theirs or dropped", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${PATH}?file=fil_plan`, signedInAs: "usr_ana", server });
    const open = await dialog("Release plan");
    await app.user.click(within(open).getByRole("button", { name: "Edit" }));
    const field = within(open).getByRole("textbox", { name: "Document text" });
    await app.user.clear(field);
    await app.user.type(field, "Mine");
    // Jonas saves version 3 while Ana edits.
    const plan = server.files.files.find((file) => file.id === "fil_plan");
    plan?.versions.push({
      version: 3,
      content: { kind: "document", markdown: "Theirs" },
      author: { type: "person", id: "usr_jonas" },
      createdAt: new Date().toISOString(),
      note: null,
    });
    await app.user.click(within(open).getByRole("button", { name: "Save" }));
    const warning = await within(open).findByRole("alert");
    expect(warning.textContent).toContain("saved version 3 while you were editing");
    expect((within(open).getByRole("textbox", { name: "Document text" }) as HTMLTextAreaElement).value).toBe(
      "Mine",
    );
    await app.user.click(within(open).getByRole("button", { name: "Save over version 3" }));
    await waitFor(() => expect(within(open).getByTestId("files-version").textContent).toBe("Version 4 of 4"));
    expect(within(open).getByText("Mine")).toBeDefined();
  });

  test("moving a file to the trash closes the preview, and its author restores it from there", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_plan`, signedInAs: "usr_ana" });
    const open = await dialog("Release plan");
    await app.user.click(within(open).getByRole("button", { name: "More for this file" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(app.address()).toBe(PATH);
    await waitFor(() =>
      expect(within(screen.getByRole("list", { name: "Files" })).queryByText("Release plan") === null).toBe(
        true,
      ),
    );
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Trash" }));
    const trash = await screen.findByRole("list", { name: "Deleted files" });
    const row = within(trash).getByText("Release plan").closest("li");
    expect(row?.textContent).toContain("30 days left");
    await app.user.click(within(trash).getByRole("button", { name: "Restore Release plan" }));
    await waitFor(() => expect(within(trash).queryByText("Release plan") === null).toBe(true));
    const path = screen.getByRole("navigation", { name: "Where you are" });
    await app.user.click(within(path).getByRole("button", { name: "Files" }));
    expect(
      await within(await screen.findByRole("list", { name: "Files" })).findByText("Release plan"),
    ).toBeDefined();
  });

  test("a file deleted while it is open says it is no longer there", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_budget`, signedInAs: "usr_ana" });
    const open = await dialog("Budget");
    expect(within(open).getByRole("columnheader", { name: "Cost" })).toBeDefined();
    await waitFor(() => expect(app.server.openSockets().length).toBe(1));
    await act(async () => {
      const budget = app.server.files.files.find((file) => file.id === "fil_budget");
      if (budget) budget.deletedAt = new Date().toISOString();
      app.server.emit("workspace_birchwood", { type: "file.deleted", fileId: "fil_budget", channelId: null });
    });
    expect(await screen.findByText("This file was deleted or is no longer available to you.")).toBeDefined();
  });
});

describe("the trash", () => {
  test("days left before each file is gone, and who may restore it", async () => {
    await renderApp({ path: `${PATH}?trash=1`, signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Trash" });
    const trash = await screen.findByRole("list", { name: "Deleted files" });
    const old = within(trash).getByText("Old flyer").closest("li");
    expect(old?.textContent).toContain("2 days left");
    expect(old?.textContent).toContain("Made by Jonas Lind");
    expect(within(trash).queryByRole("button", { name: "Restore Old flyer" }) === null).toBe(true);
    expect(screen.getByText(/Only a file's author or an admin can restore it\./)).toBeDefined();
    const mine = within(trash).getByText("Draft poster").closest("li");
    expect(mine?.textContent).toContain("29 days left");
    expect(within(trash).getByRole("button", { name: "Restore Draft poster" })).toBeDefined();
  });

  test("an admin may restore anyone's file; an empty trash says what it is for", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${PATH}?trash=1`, signedInAs: "usr_jonas", server });
    const trash = await screen.findByRole("list", { name: "Deleted files" });
    expect(within(trash).getAllByRole("button", { name: /^Restore / })).toHaveLength(2);
    app.unmount();
    for (const file of server.files.files) file.deletedAt = null;
    await renderApp({ path: `${PATH}?trash=1`, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("The trash is empty")).toBeDefined();
  });
});

describe("a file's preview, past the happy path", () => {
  test("an audio file shows its transcript under the player", async () => {
    const server = newServer();
    const notes = server.files.files.find((file) => file.id === "fil_notes");
    const [first] = notes?.versions ?? [];
    if (first) first.content = uploaded("memo.wav", 64, "audio/wav", { extract: "ready", totalPages: 1 });
    server.files.pages = [{ page: 1, markdown: "About the roof." }];
    await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana", server });
    const open = await dialog("field-notes.txt");
    expect(await within(open).findByText("About the roof.")).toBeDefined();
    expect(open.querySelector("audio")).not.toBeNull();
  });

  test("an audio file that doesn't load still shows its transcript", async () => {
    const server = newServer();
    const notes = server.files.files.find((file) => file.id === "fil_notes");
    const [first] = notes?.versions ?? [];
    if (first) first.content = uploaded("memo.wav", 64, "audio/wav", { extract: "ready", totalPages: 1 });
    server.files.pages = [{ page: 1, markdown: "About the roof." }];
    server.force("getFileBlob", { kind: "error", status: 404, code: "not_found" }, 99);
    await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana", server });
    const open = await dialog("field-notes.txt");
    expect(await within(open).findByRole("alert")).toBeDefined();
    expect(await within(open).findByText("About the roof.")).toBeDefined();
  });

  test("a new version over 1 GB is refused before anything is sent", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana" });
    const open = await dialog("field-notes.txt");
    const huge = new File([new Uint8Array(1)], "field-notes.txt", { type: "text/plain" });
    Object.defineProperty(huge, "size", { value: 1024 * 1024 * 1024 + 1 });
    await app.user.upload(within(open).getByTestId("files-new-version"), huge);
    expect(await within(open).findByText("Files are limited to 1 GB.")).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "createFileUpload")).toBe(false);
  });

  test("a restore that fails says why", async () => {
    const server = newServer();
    server.force("restoreFile", { kind: "error", status: 403, code: "forbidden" });
    const app = await renderApp({ path: `${PATH}?trash=1`, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Restore Old flyer" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The file could not be restored");
    expect(alert.textContent).toContain("You don't have permission to do that.");
  });
});

describe("a file's preview when things go wrong meanwhile", () => {
  test("an interrupted new version goes on from where it stopped when the same file is picked again", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const first = await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana", server });
    const open = await dialog("field-notes.txt");
    const held = server.hold("replaceFileUpload");
    const file = new File([new Uint8Array(8)], "field-notes.txt", { type: "text/plain", lastModified: 1 });
    await first.user.upload(within(open).getByTestId("files-new-version"), file);
    await waitFor(() => expect(server.files.uploads).toHaveLength(1));
    first.unmount();
    held.release();
    const again = await renderApp({
      path: `${PATH}?file=fil_notes`,
      signedInAs: "usr_ana",
      server,
      store: first.runtime.store,
    });
    const reopened = await dialog("field-notes.txt");
    await again.user.upload(within(reopened).getByTestId("files-new-version"), file);
    await waitFor(() =>
      expect(within(reopened).getByTestId("files-version").textContent).toBe("Version 2 of 2"),
    );
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(1);
  });

  test("after a conflict, text typed while the newest version is asked for stays", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${PATH}?file=fil_plan`, signedInAs: "usr_ana", server });
    const open = await dialog("Release plan");
    await app.user.click(within(open).getByRole("button", { name: "Edit" }));
    const field = within(open).getByRole("textbox", { name: "Document text" }) as HTMLTextAreaElement;
    await app.user.clear(field);
    await app.user.type(field, "Mine");
    server.files.files
      .find((file) => file.id === "fil_plan")
      ?.versions.push({
        version: 3,
        content: { kind: "document", markdown: "Theirs" },
        author: { type: "person", id: "usr_jonas" },
        createdAt: new Date().toISOString(),
        note: null,
      });
    const asked = server.delay("getFile");
    await app.user.click(within(open).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(field.readOnly).toBe(false));
    await app.user.type(field, " and more");
    asked.release();
    await within(open).findByRole("button", { name: "Save over version 3" });
    expect(field.value).toBe("Mine and more");
  });

  test("a history that could not be loaded has a retry", async () => {
    const server = newServer();
    server.force("listFileVersions", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const app = await renderApp({ path: `${PATH}?file=fil_plan`, signedInAs: "usr_ana", server });
    const open = await dialog("Release plan");
    const alert = await within(open).findByRole("alert");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(open).findByRole("list", { name: "History" })).toBeDefined();
  });

  test("the open trash drops a file restored in another session", async () => {
    const app = await renderApp({ path: `${PATH}?trash=1`, signedInAs: "usr_ana" });
    const trash = await screen.findByRole("list", { name: "Deleted files" });
    await waitFor(() => expect(app.server.openSockets().length).toBe(1));
    await act(async () => {
      const old = app.server.files.files.find((file) => file.id === "fil_old");
      if (old) old.deletedAt = null;
      app.server.emit("workspace_birchwood", { type: "file.updated", fileId: "fil_old", channelId: null });
    });
    await waitFor(() => expect(within(trash).queryByText("Old flyer") === null).toBe(true));
  });

  test("a private project author demoted to viewer cannot upload a new version or delete in preview (S2)", async () => {
    const server = newServer();
    server.work.projects.push({
      id: "prj_priv_preview",
      workspaceId: "workspace_birchwood",
      sectorId: null,
      name: "Private Preview",
      description: null,
      color: "cobalt",
      icon: null,
      visibility: "private",
      position: 99,
      defaultView: "list",
      archivedAt: null,
      createdBy: "usr_ana",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    server.work.projectMembers.push(
      {
        workspaceId: "workspace_birchwood",
        projectId: "prj_priv_preview",
        userId: "usr_ana",
        role: "manager",
        createdAt: new Date().toISOString(),
      },
      {
        workspaceId: "workspace_birchwood",
        projectId: "prj_priv_preview",
        userId: "usr_iris",
        role: "viewer",
        createdAt: new Date().toISOString(),
      },
    );
    server.files.files.push({
      workspaceId: "workspace_birchwood",
      id: "fil_priv_viewer",
      title: "viewer-file.txt",
      kind: "file",
      channelId: null,
      threadId: null,
      projectId: "prj_priv_preview",
      createdBy: { type: "person", id: "usr_iris" },
      createdAt: new Date().toISOString(),
      deletedAt: null,
      versions: [
        {
          version: 1,
          content: uploaded("viewer-file.txt", 128, "text/plain", { text: "Read-only preview." }),
          author: { type: "person", id: "usr_iris" },
          createdAt: new Date().toISOString(),
          note: null,
        },
      ],
    });

    await renderApp({ path: `${PATH}?file=fil_priv_viewer`, signedInAs: "usr_iris", server });
    const open = await dialog("viewer-file.txt");
    expect(within(open).getByText("Read-only preview.")).toBeDefined();
    expect(within(open).queryByRole("button", { name: "More for this file" })).toBeNull();
    expect(within(open).queryByTestId("files-new-version")).toBeNull();
  });

  test("demoting an author while a document is open in edit mode keeps the draft read-only and disables Save and Save over (S2)", async () => {
    const server = newServer();
    const now = new Date().toISOString();
    server.work.projects.push({
      id: "prj_priv_live",
      workspaceId: "workspace_birchwood",
      sectorId: null,
      name: "Live Demotion",
      description: null,
      color: "cobalt",
      icon: null,
      visibility: "private",
      position: 100,
      defaultView: "list",
      archivedAt: null,
      createdBy: "usr_ana",
      createdAt: now,
      updatedAt: now,
    });
    const irisMembership = {
      workspaceId: "workspace_birchwood",
      projectId: "prj_priv_live",
      userId: "usr_iris",
      role: "editor" as "editor" | "viewer" | "manager",
      createdAt: now,
    };
    server.work.projectMembers.push(
      {
        workspaceId: "workspace_birchwood",
        projectId: "prj_priv_live",
        userId: "usr_ana",
        role: "manager",
        createdAt: now,
      },
      irisMembership,
    );
    const liveDoc = {
      workspaceId: "workspace_birchwood",
      id: "fil_priv_live_doc",
      title: "Live Draft",
      kind: "document" as const,
      channelId: null,
      threadId: null,
      projectId: "prj_priv_live",
      createdBy: { type: "person" as const, id: "usr_iris" },
      createdAt: now,
      deletedAt: null,
      versions: [
        {
          version: 1,
          content: { kind: "document" as const, markdown: "Initial draft" },
          author: { type: "person" as const, id: "usr_iris" },
          createdAt: now,
          note: null,
        },
      ],
    };
    server.files.files.push(liveDoc);

    const app = await renderApp({ path: `${PATH}?file=fil_priv_live_doc`, signedInAs: "usr_iris", server });
    const open = await dialog("Live Draft");
    await waitFor(() => expect(server.openSockets().length).toBe(1));

    await app.user.click(within(open).getByRole("button", { name: "Edit" }));
    const field = within(open).getByRole("textbox", { name: "Document text" }) as HTMLTextAreaElement;
    await app.user.type(field, " - unsaved");
    expect(field.value).toBe("Initial draft - unsaved");
    expect(field.readOnly).toBe(false);

    // Demote Iris editor -> viewer while edit mode is open and emit project.updated.
    await act(async () => {
      irisMembership.role = "viewer";
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_priv_live" });
    });

    const saveBtn = within(open).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(true));
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe("Initial draft - unsaved");
    await app.user.type(field, " blocked");
    expect(field.value).toBe("Initial draft - unsaved");
    await app.user.click(saveBtn);
    expect(server.calls.filter((c) => c.method === "createFileVersion")).toHaveLength(0);

    // Re-promote to trigger a version conflict, then demote again while "Save over" is visible.
    await act(async () => {
      irisMembership.role = "editor";
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_priv_live" });
    });
    await waitFor(() => expect(saveBtn.disabled).toBe(false));

    liveDoc.versions.push({
      version: 2,
      content: { kind: "document", markdown: "Remote v2" },
      author: { type: "person", id: "usr_ana" },
      createdAt: now,
      note: null,
    });
    await app.user.click(saveBtn);
    const saveOverBtn = (await within(open).findByRole("button", {
      name: "Save over version 2",
    })) as HTMLButtonElement;
    expect(saveOverBtn.disabled).toBe(false);
    expect(server.calls.filter((c) => c.method === "createFileVersion")).toHaveLength(1);

    await act(async () => {
      irisMembership.role = "viewer";
      server.emit("workspace_birchwood", { type: "project.updated", projectId: "prj_priv_live" });
    });
    await waitFor(() => expect(saveOverBtn.disabled).toBe(true));
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe("Initial draft - unsaved");
    await app.user.click(saveOverBtn);
    expect(server.calls.filter((c) => c.method === "createFileVersion")).toHaveLength(1);
  });
});
