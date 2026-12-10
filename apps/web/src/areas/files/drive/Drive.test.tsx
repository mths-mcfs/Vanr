// The Drive as a person uses it: the list and its filters, the thumbnails, uploads in parts, the preview
// with its history and versions, the trash, and changes made elsewhere showing up without a reload.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/files";
const list = () => screen.findByRole("list", { name: "Files" });
/** The name of each file, in the list's order: the first words of each row. */
const names = async () =>
  within(await list())
    .getAllByRole("listitem")
    .map((item) => within(item).getAllByText(/./)[0]?.textContent);
/** A row opens with the file's name; its date and kind follow in the same button. */
const opener = (name: string) => new RegExp(`^${name.replaceAll(".", "\\.")}`);
const card = async (name: string) => {
  const items = within(await list()).getAllByRole("listitem");
  const found = items.find((item) => within(item).queryByRole("button", { name: opener(name) }) !== null);
  if (found === undefined) throw new Error(`no file named ${name}`);
  return found;
};
const filterBy = async (
  app: { user: { click: (element: Element) => Promise<void> } },
  current: RegExp,
  choice: string,
) => {
  await app.user.click(screen.getByRole("button", { name: current }));
  await app.user.click(await screen.findByRole("menuitemradio", { name: choice }));
};
const picked = (name: string, size: number, type = "text/plain") =>
  new File([new Uint8Array(size)], name, { type, lastModified: 1 });

describe("the Drive", () => {
  test("lists every file as a row: its name, who changed it and when, its kind and version", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Files" });
    expect(await names()).toEqual(["field-notes.txt", "Release plan", "Budget"]);
    const notes = await card("field-notes.txt");
    expect(notes.textContent).toContain("File, version 1");
    expect(notes.textContent).toContain("Scout, yesterday");
    expect((await card("Release plan")).textContent).toContain("Document, version 2");
    expect(screen.getByRole("button", { name: "Upload files" })).toBeDefined();
    expect(document.title).toBe("Files | Birchwood Labs | Vanr");
  });

  test("a new document and the trash are in the more menu", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "New document" }));
    expect(await screen.findByRole("dialog", { name: "New document" })).toBeDefined();
    await app.user.keyboard("{Escape}");
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Trash" }));
    expect(await screen.findByRole("list", { name: "Deleted files" })).toBeDefined();
    expect(app.address()).toBe(`${PATH}?trash=1`);
  });

  test("filters by who made a file and by kind, and says when nothing is left", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    await filterBy(app, /^Filter$/, "The agent");
    expect(await names()).toEqual(["field-notes.txt"]);
    await filterBy(app, /^The agent$/, "Table");
    expect(screen.getByRole("button", { name: "The agent, Table" })).toBeDefined();
    expect(await screen.findByText("No file matches these filters")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await names()).toEqual(["field-notes.txt", "Release plan", "Budget"]);
  });

  test("searches by name and shows the files whose text has the words", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    await app.user.type(screen.getByRole("searchbox", { name: "Search files by name" }), "ink");
    expect(await screen.findByText("No file matches these filters")).toBeDefined();
    const inside = await screen.findByRole("list", { name: "Found inside files" });
    await app.user.click(within(inside).getByRole("button", { name: opener("field-notes.txt") }));
    await screen.findByRole("dialog", { name: "field-notes.txt" });
    expect(app.address()).toBe(`${PATH}?file=fil_notes`);
  });

  test("rows by default, thumbnails on request: the choice is kept for the next visit", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    const thumbnails = () => screen.getByRole("button", { name: "Show thumbnails" });
    expect(thumbnails().getAttribute("aria-pressed")).toBe("false");
    await app.user.click(thumbnails());
    expect(thumbnails().getAttribute("aria-pressed")).toBe("true");
    expect(await names()).toEqual(["field-notes.txt", "Release plan", "Budget"]);
    app.unmount();
    await renderApp({ path: PATH, signedInAs: "usr_ana", store: app.runtime.store });
    await list();
    expect(thumbnails().getAttribute("aria-pressed")).toBe("true");
  });

  test("loading, failed with a retry that works, and empty", async () => {
    const server = newServer();
    const held = server.hold("listFiles");
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    expect(await within(screen.getByRole("main")).findByText("Loading")).toBeDefined();
    held.release();
    await list();
    app.unmount();

    server.force("listFiles", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const again = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    const alert = await within(screen.getByRole("main")).findByRole("alert");
    expect(alert.textContent).toContain("The files could not be loaded");
    await again.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await list();
    again.unmount();

    server.files.files = [];
    await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No files yet")).toBeDefined();
  });

  test("uploads several files one at a time, in parts, and lists them when done", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    await app.user.upload(screen.getByTestId("files-upload"), [
      picked("press.txt", 10),
      picked("ink.txt", 3),
    ]);
    const tray = await screen.findByRole("list", { name: "Uploads" });
    await waitFor(() => expect(within(tray).getAllByText("Uploaded")).toHaveLength(2));
    expect(server.calls.filter((call) => call.method === "replaceFileUpload")).toHaveLength(4);
    await waitFor(async () => expect(await names()).toContain("press.txt"));
    expect(await names()).toContain("ink.txt");
    await app.user.click(screen.getByRole("button", { name: "Clear finished" }));
    expect(screen.queryByRole("list", { name: "Uploads" }) === null).toBe(true);
  });

  test("a file over 1 GB is refused before anything is sent", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    const huge = picked("huge.bin", 1);
    Object.defineProperty(huge, "size", { value: 1024 * 1024 * 1024 + 1 });
    await app.user.upload(screen.getByTestId("files-upload"), huge);
    const tray = await screen.findByRole("list", { name: "Uploads" });
    expect(within(tray).getByText("Too big")).toBeDefined();
    expect(within(tray).getByText("Files are limited to 1 GB.")).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "createFileUpload")).toBe(false);
  });

  test("an upload can be paused and goes on from where it stopped", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    const held = server.hold("replaceFileUpload");
    await app.user.upload(screen.getByTestId("files-upload"), picked("long.txt", 8));
    const tray = await screen.findByRole("list", { name: "Uploads" });
    await within(tray).findByText("Uploading");
    await app.user.click(within(tray).getByRole("button", { name: "Pause long.txt" }));
    expect(within(tray).getByText("Paused")).toBeDefined();
    held.release();
    await app.user.click(within(tray).getByRole("button", { name: "Resume long.txt" }));
    await within(tray).findByText("Uploaded");
    // One session for the whole file: resuming did not start over.
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(1);
  });

  test("a failed upload says why and can be tried again", async () => {
    const server = newServer();
    server.force("createFileUpload", { kind: "error", status: 429, code: "upload.too_many" });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    await app.user.upload(screen.getByTestId("files-upload"), picked("late.txt", 2));
    const tray = await screen.findByRole("list", { name: "Uploads" });
    expect(await within(tray).findByText("Finish or cancel other uploads first.")).toBeDefined();
    await app.user.click(within(tray).getByRole("button", { name: "Try late.txt again" }));
    await within(tray).findByText("Uploaded");
  });

  test("a file someone else adds shows up without a reload", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await list();
    await waitFor(() => expect(app.server.openSockets().length).toBe(1));
    await act(async () => {
      app.server.files.files.push({
        ...structuredClone(app.server.files.files[2]),
        id: "fil_new",
        title: "Paper stock",
      } as never);
      app.server.emit("workspace_birchwood", { type: "file.created", fileId: "fil_new", channelId: null });
    });
    await waitFor(async () => expect(await names()).toContain("Paper stock"));
  });
});

describe("the Drive's uploads, past the happy path", () => {
  test("a file picked again after a reload goes on with its session, and a finished one is not made twice", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const first = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    const held = server.hold("completeFileUpload");
    const file = picked("again.txt", 8);
    await first.user.upload(screen.getByTestId("files-upload"), file);
    // The completion reaches the server, but the page goes away before its answer.
    await waitFor(() => expect(server.calls.some((call) => call.method === "completeFileUpload")).toBe(true));
    first.unmount();
    held.release();
    await waitFor(() => expect(server.files.uploads[0]?.status).toBe("done"));
    const count = server.files.files.length;
    const again = await renderApp({ path: PATH, signedInAs: "usr_ana", server, store: first.runtime.store });
    await list();
    await again.user.upload(screen.getByTestId("files-upload"), file);
    await within(await screen.findByRole("list", { name: "Uploads" })).findByText("Uploaded");
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(1);
    expect(server.files.files).toHaveLength(count);
  });

  test("clearing a failed upload also closes its session on the server", async () => {
    const server = newServer();
    server.files.partSize = 4;
    server.force("replaceFileUpload", { kind: "error", status: 400, code: "upload.empty_part" });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    await app.user.upload(screen.getByTestId("files-upload"), picked("broken.txt", 8));
    const tray = await screen.findByRole("list", { name: "Uploads" });
    await within(tray).findByText("Failed");
    expect(server.files.uploads).toHaveLength(1);
    await app.user.click(screen.getByRole("button", { name: "Clear finished" }));
    await waitFor(() => expect(server.files.uploads).toHaveLength(0));
  });
});

describe("the Drive's uploads when the network or the session fails", () => {
  test("a lost completion and a failed lookup of the session never make the file twice", async () => {
    const server = newServer();
    server.files.partSize = 4;
    const first = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    const held = server.hold("completeFileUpload");
    const file = picked("twice.txt", 8);
    await first.user.upload(screen.getByTestId("files-upload"), file);
    // The completion reaches the server before the page goes away.
    await waitFor(() => expect(server.calls.some((call) => call.method === "completeFileUpload")).toBe(true));
    first.unmount();
    held.release();
    await waitFor(() => expect(server.files.uploads[0]?.status).toBe("done"));
    const count = server.files.files.length;
    // After the reload, asking about the remembered session fails for a moment.
    server.force("getFileUpload", { kind: "error", status: 503, code: "http_503" });
    const again = await renderApp({ path: PATH, signedInAs: "usr_ana", server, store: first.runtime.store });
    await list();
    await again.user.upload(screen.getByTestId("files-upload"), file);
    const tray = await screen.findByRole("list", { name: "Uploads" });
    await within(tray).findByText("Failed");
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(1);
    await again.user.click(within(tray).getByRole("button", { name: "Try twice.txt again" }));
    await within(tray).findByText("Uploaded");
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(1);
    expect(server.files.files).toHaveLength(count);
  });

  test("a retry after the session expired starts a new session", async () => {
    const server = newServer();
    server.files.partSize = 4;
    server.force("replaceFileUpload", { kind: "error", status: 400, code: "upload.empty_part" });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    await app.user.upload(screen.getByTestId("files-upload"), picked("late.txt", 8));
    const tray = await screen.findByRole("list", { name: "Uploads" });
    await within(tray).findByText("Failed");
    // The session expires on the server.
    server.files.uploads.length = 0;
    await app.user.click(within(tray).getByRole("button", { name: "Try late.txt again" }));
    await within(tray).findByText("Uploaded");
    expect(server.calls.filter((call) => call.method === "createFileUpload")).toHaveLength(2);
  });

  test("an open file deleted elsewhere is found gone when the list is asked again", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana" });
    await screen.findByRole("dialog", { name: "field-notes.txt" });
    // Its channel's event never reaches this person; the list's next refresh no longer has it.
    const notes = app.server.files.files.find((file) => file.id === "fil_notes");
    if (notes) notes.deletedAt = new Date().toISOString();
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("listFiles"),
      });
    });
    expect(await screen.findByText("This file was deleted or is no longer available to you.")).toBeDefined();
  });

  test("with a name filter on, an open file that is no longer readable is still found gone", async () => {
    const app = await renderApp({ path: `${PATH}?file=fil_notes`, signedInAs: "usr_ana" });
    await screen.findByRole("dialog", { name: "field-notes.txt" });
    await app.user.keyboard("{Escape}");
    await app.user.type(screen.getByRole("searchbox", { name: "Search files by name" }), "field");
    await app.user.click(
      await within(await list()).findByRole("button", { name: opener("field-notes.txt") }),
    );
    await screen.findByRole("dialog", { name: "field-notes.txt" });
    // Access goes away in another session; only the next refresh of the list can tell.
    const notes = app.server.files.files.find((file) => file.id === "fil_notes");
    if (notes) notes.deletedAt = new Date().toISOString();
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("listFiles"),
      });
    });
    expect(await screen.findByText("This file was deleted or is no longer available to you.")).toBeDefined();
  });

  test("a failed search inside files says so, with a retry", async () => {
    const server = newServer();
    // Typing asks for "in" and then "ink", each with its retries.
    server.force("getSearch", { kind: "error", status: 500, code: "internal" }, 2 * (1 + QUERY_RETRIES));
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await list();
    await app.user.type(screen.getByRole("searchbox", { name: "Search files by name" }), "ink");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The search inside files did not go through");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Found inside files" })).toBeDefined();
  });
});
