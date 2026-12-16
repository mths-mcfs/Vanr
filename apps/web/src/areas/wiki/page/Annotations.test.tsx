// Who reads a page, its comments and its proposals, as a person uses them: restricting a page to some
// people, replying to and resolving a comment, accepting an agent's proposed change, and where a
// picked passage anchors in the published text.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { anchorAt } from "@vanr/engine/wiki/anchor";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { FakeCollabSocket } from "../../../../test/live-socket.ts";
import { trimPicked } from "../editor/Editor.tsx";
import { anchorFor, inPublished } from "./Annotations.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;
/** The page with its drawer open on its comments and proposals. */
const NOTES = `${PAGE}?about=notes`;
const side = () => screen.findByRole("dialog", { name: "Comments and proposals" });

/** A server whose checklist has open comment threads, by Jonas then Íris. */
function withThreads(count: number) {
  const server = newServer();
  const checklist = server.wiki.pages[0];
  const authors = ["usr_jonas", "usr_iris"];
  if (checklist !== undefined)
    checklist.comments = authors.slice(0, count).map((author, n) => ({
      id: `ann_t${n}`,
      agentId: null,
      anchor: null,
      anchorState: null,
      author: { type: "person" as const, id: author },
      body: `Question ${n + 1}`,
      createdAt: "2026-11-14T10:00:00.000Z",
      handledAt: null,
      handledBy: null,
      parentId: null,
      status: "open" as const,
    }));
  return server;
}

describe("access, comments and proposals", () => {
  test("who created a page restricts it to some people; it shows as restricted, and only they keep it", async () => {
    const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Ink suppliers" });
    await app.user.click(screen.getByRole("button", { name: "Page actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Who reads it…" }));
    const dialog = await screen.findByRole("dialog", { name: "Who reads Ink suppliers" });
    await app.user.click(within(dialog).getByRole("radio", { name: /Only some people and agents/ }));
    const you = within(dialog).getByRole("checkbox", { name: "Ana Beatriz Souza (you)" });
    expect(you.getAttribute("aria-checked")).toBe("true");
    await app.user.click(within(dialog).getByRole("checkbox", { name: "Jonas Lind" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await screen.findAllByText("Only Jonas Lind, Ana Beatriz Souza")).length > 0).toBe(true);
    app.unmount();

    await renderApp({ path: WIKI, signedInAs: "usr_iris", server: app.server });
    const tree = await screen.findByRole("navigation", { name: "Pages by folder" });
    await waitFor(() =>
      expect(within(tree).queryByRole("link", { name: /Ink suppliers/ }) === null).toBe(true),
    );
  });

  test("restricting waits for the live changes still on their way, and keeps the page as it is when they don't arrive", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    FakeCollabSocket.holdAcks = true;
    try {
      const app = await renderApp({
        path: `${WIKI}/ink-suppliers`,
        signedInAs: "usr_ana",
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Syncing changes…"));
      await app.user.click(screen.getByRole("button", { name: "Page actions" }));
      await app.user.click(await screen.findByRole("menuitem", { name: "Who reads it…" }));
      const dialog = await screen.findByRole("dialog", { name: "Who reads Ink suppliers" });
      await app.user.click(within(dialog).getByRole("radio", { name: /Only some people and agents/ }));
      await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(
        await within(dialog).findByText(
          "Some changes are still syncing. Try again in a moment, so none is lost.",
          {},
          { timeout: 6000 },
        ),
      ).toBeDefined();
      const ink = app.server.wiki.pages.find((each) => each.title === "Ink suppliers");
      expect(ink?.access ?? null).toBe(null);
    } finally {
      FakeCollabSocket.holdAcks = false;
    }
  }, 15000);

  test("while who reads the page is being saved, its text can't be edited and the dialog stays open", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    const app = await renderApp({
      path: `${WIKI}/ink-suppliers?mode=edit`,
      signedInAs: "usr_ana",
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Version 1 published"));
    let text: HTMLElement | undefined;
    await waitFor(() => {
      text = screen.getByRole("textbox", { name: "Text of Ink suppliers" });
      expect(text.getAttribute("contenteditable")).toBe("true");
    });
    await app.user.click(screen.getByRole("button", { name: "Page actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Who reads it…" }));
    const dialog = await screen.findByRole("dialog", { name: "Who reads Ink suppliers" });
    await app.user.click(within(dialog).getByRole("radio", { name: /Only some people and agents/ }));
    const held = app.server.hold("setWikiPageAccess");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "setWikiPageAccess")).toHaveLength(1),
    );
    await waitFor(() => expect(text?.getAttribute("contenteditable")).toBe("false"));
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
    // What it sends can't change under it either.
    expect(
      within(dialog).getByRole("checkbox", { name: "Jonas Lind" }).hasAttribute("disabled") &&
        within(dialog)
          .getByRole("radio", { name: /Everyone in the workspace/ })
          .hasAttribute("disabled"),
    ).toBe(true);
    held.release();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Who reads Ink suppliers" }) === null).toBe(true),
    );
  });

  test("restricting first sends the field changes still waiting their turn", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    const app = await renderApp({
      path: `${WIKI}/ink-suppliers?about=properties`,
      signedInAs: "usr_ana",
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Version 1 published"));
    const held = app.server.hold("updateWikiPageMeta");
    const field = await screen.findByRole("textbox", { name: "Add to Tags" });
    await app.user.type(field, "a{Enter}");
    await app.user.type(field, "b{Enter}");
    const calls = () => app.server.calls.map((call) => call.method);
    await waitFor(() => expect(calls().filter((method) => method === "updateWikiPageMeta")).toHaveLength(1));
    await app.user.click(screen.getByRole("button", { name: "Page actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Who reads it…" }));
    const dialog = await screen.findByRole("dialog", { name: "Who reads Ink suppliers" });
    await app.user.click(within(dialog).getByRole("radio", { name: /Only some people and agents/ }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    held.release();
    await waitFor(() => expect(calls().includes("setWikiPageAccess")).toBe(true));
    // Both tags reached the page, before who reads it changed.
    expect(calls().lastIndexOf("updateWikiPageMeta") < calls().indexOf("setWikiPageAccess")).toBe(true);
    const ink = app.server.wiki.pages.find((each) => each.title === "Ink suppliers");
    expect(ink?.tags.includes("a") === true && ink.tags.includes("b")).toBe(true);
  });

  test("after a revoked read who reads the page can no longer be changed from it", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    const app = await renderApp({
      path: `${WIKI}/ink-suppliers`,
      signedInAs: "usr_ana",
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Version 1 published"));
    // The refetch fails without saying "not found", so the cached page stays on screen to read.
    app.server.force("getWikiPage", { kind: "error", status: 500, code: "internal" }, 50);
    await act(async () => FakeCollabSocket.instances[0]?.serverClose(4403, "access-revoked"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Read only"));
    await app.user.click(screen.getByRole("button", { name: "Page actions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Who reads it…" }) === null).toBe(true);
  });

  test("someone who did not create a page is not offered who reads it", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Press checklist" });
    await app.user.click(screen.getByRole("button", { name: "Page actions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Who reads it…" }) === null).toBe(true);
  });

  test("an agent's proposed change is accepted on its own and lands as a new version", async () => {
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana" });
    const panel = await side();
    const proposals = await within(panel).findByRole("region", { name: "1 proposal to review" });
    expect(within(proposals).getByText("Proposed by Scout")).toBeDefined();
    expect(within(proposals).getByText("Cover the press and switch it off.")).toBeDefined();
    await app.user.click(within(proposals).getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("Saved as version 3.")).toBeDefined();
    await waitFor(() =>
      expect(within(panel).queryByRole("region", { name: "1 proposal to review" }) === null).toBe(true),
    );
    expect(app.server.wiki.pages[0]?.versions.at(-1)?.body).toContain("Cover the press and switch it off.");
  });

  test("a proposed change that no longer applies is said so, and nothing is told saved", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    const last = checklist?.versions.at(-1);
    // Someone published a new text of that sentence before the review.
    if (last !== undefined) last.body = last.body.replace("Cover the press.", "Cover the stove.");
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const panel = await side();
    const proposals = await within(panel).findByRole("region", { name: "1 proposal to review" });
    await app.user.click(within(proposals).getByRole("button", { name: "Accept" }));
    expect(
      await screen.findByText("A change no longer applies to the page, so it was not saved."),
    ).toBeDefined();
    expect(await within(panel).findByText("No longer applies")).toBeDefined();
    // Nothing is left to review: the heading says so, not "0 proposals".
    expect(within(panel).getByRole("region", { name: "No proposals left to review" })).toBeDefined();
    expect(screen.queryByText(/^Saved as version/) === null).toBe(true);
    expect(checklist?.versions.length).toBe(2);
  });

  test("a rejected change says so, without a version it did not make", async () => {
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana" });
    const panel = await side();
    const proposals = await within(panel).findByRole("region", { name: "1 proposal to review" });
    await app.user.click(within(proposals).getByRole("button", { name: "Reject" }));
    expect(await screen.findByText("Change rejected.")).toBeDefined();
    expect(screen.queryByText(/^Saved as version/) === null).toBe(true);
  });

  test("when the live document turns read only, deciding a proposal goes away with it", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    await renderApp({
      path: NOTES,
      signedInAs: "usr_iris",
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    const panel = await side();
    const proposals = await within(panel).findByRole("region", { name: "1 proposal to review" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Version 2 published"));
    expect(within(proposals).getByRole("button", { name: "Accept" })).toBeDefined();
    // The server reopens the page read only for this person, before the page itself says so.
    FakeCollabSocket.nextScope = "readonly";
    await act(async () => FakeCollabSocket.instances[0]?.serverClose(4409, "reconnect-read-only"));
    await waitFor(() =>
      expect(within(proposals).queryByRole("button", { name: "Accept" }) === null).toBe(true),
    );
    FakeCollabSocket.nextScope = "read-write";
  });

  describe("by its passage in the text", () => {
    const inText = async () =>
      within(await screen.findByRole("textbox", { name: "Text of Press checklist" })).findByRole("region", {
        name: "Proposed by Scout",
      });

    test("a change is accepted there as it is beside the page: one decision, one version", async () => {
      const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
      const change = await inText();
      expect(within(change).getByText("Cover the press and switch it off.")).toBeDefined();
      const held = app.server.hold("decideWikiAnnotation");
      await app.user.dblClick(within(change).getByRole("button", { name: "Accept" }));
      held.release();
      expect(await screen.findByText("Saved as version 3.")).toBeDefined();
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Proposed by Scout" }) === null).toBe(true),
      );
      const decisions = app.server.calls.filter((call) => call.method === "decideWikiAnnotation");
      expect(decisions).toHaveLength(1);
      expect(app.server.wiki.pages[0]?.versions).toHaveLength(3);
      expect(app.server.wiki.pages[0]?.versions.at(-1)?.body).toContain("Cover the press and switch it off.");
    });

    test("a change whose passage was published over meanwhile is said not to apply, and saves nothing", async () => {
      const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
      const change = await inText();
      const versions = app.server.wiki.pages[0]?.versions;
      const last = versions?.at(-1);
      if (last !== undefined) last.body = last.body.replace("Cover the press.", "Cover the stove.");
      await app.user.click(within(change).getByRole("button", { name: "Accept" }));
      expect(
        await screen.findByText("A change no longer applies to the page, so it was not saved."),
      ).toBeDefined();
      expect(versions).toHaveLength(2);
      expect(screen.queryByText(/^Saved as version/) === null).toBe(true);
    });

    test("a decision that fails is said by its change, which stays to be decided", async () => {
      const app = await renderApp({ path: NOTES, signedInAs: "usr_ana" });
      const change = await inText();
      const said = change.textContent;
      app.server.force("decideWikiAnnotation", { kind: "error", status: 500, code: "internal" });
      await app.user.click(within(change).getByRole("button", { name: "Accept" }));
      const alert = await screen.findByRole("alert");
      expect(change.textContent).not.toBe(said);
      expect(change.textContent).toContain(alert.textContent ?? "");
      await app.user.click(within(change).getByRole("button", { name: "Accept" }));
      expect(await screen.findByText("Saved as version 3.")).toBeDefined();
    });

    test("what it would bring is shown as written: no image or diagram of it is on the page", async () => {
      const server = newServer();
      const hunk = server.wiki.pages[0]?.proposals?.[0]?.hunks[0];
      const asked =
        "![x](https://attacker.example/p) <img src='https://attacker.example/q'>\n\n```mermaid\ngraph LR; A-->B\n```";
      if (hunk !== undefined) hunk.newStr = asked;
      await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
      const change = await inText();
      expect(change.querySelector("ins")?.textContent).toContain(asked);
      expect(
        document.querySelector("[src*='attacker.example'], [href*='attacker.example'], .wiki-diagram") ===
          null,
      ).toBe(true);
    });

    test("a change that takes the passage out says so", async () => {
      const server = newServer();
      const hunk = server.wiki.pages[0]?.proposals?.[0]?.hunks[0];
      if (hunk !== undefined) hunk.newStr = "";
      await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
      expect(within(await inText()).getByText("Takes this passage out.")).toBeDefined();
    });

    test("who may not edit the page reads the change there without deciding it", async () => {
      const server = newServer();
      const checklist = server.wiki.pages[0];
      if (checklist !== undefined) checklist.locked = true;
      await renderApp({ path: PAGE, signedInAs: "usr_iris", server });
      expect(within(await inText()).queryByRole("button") === null).toBe(true);
    });
  });

  test("a member who may not edit the page reads a proposal without deciding it", async () => {
    await renderApp({ path: `${WIKI}/holidays`, signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Holidays" });
    expect(screen.queryByRole("button", { name: "Accept" }) === null).toBe(true);
  });

  test("a comment thread: reply, resolve and reopen", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist === undefined) throw new Error("no page");
    checklist.comments = [
      {
        id: "ann_c1",
        agentId: null,
        anchor: {
          quote: "Clean the rollers",
          prefix: "# Before a run\n\n",
          suffix: " and check",
          position: 16,
        },
        anchorState: "ok",
        author: { type: "person", id: "usr_jonas" },
        body: "Which cleaner?",
        createdAt: "2026-11-14T10:00:00.000Z",
        handledAt: null,
        handledBy: null,
        parentId: null,
        status: "open",
      },
    ];
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const panel = await side();
    const list = await within(panel).findByRole("list", { name: "Comments" });
    expect(within(list).getByText("Clean the rollers")).toBeDefined();
    expect(within(panel).getByRole("heading", { name: "1 open comment" })).toBeDefined();
    await app.user.click(within(list).getByRole("button", { name: "Reply" }));
    await app.user.type(within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }), "The blue one.");
    await app.user.click(within(list).getByRole("button", { name: "Comment" }));
    expect(await within(list).findByText("The blue one.")).toBeDefined();
    await app.user.click(within(list).getByRole("button", { name: "Resolve" }));
    expect(await within(list).findByText("Resolved by Ana Beatriz Souza")).toBeDefined();
    expect(within(panel).getByRole("heading", { name: "0 open comments" })).toBeDefined();
    await app.user.click(within(list).getByRole("button", { name: "Reopen" }));
    await waitFor(() =>
      expect(within(list).queryByText("Resolved by Ana Beatriz Souza") === null).toBe(true),
    );
  });

  test("a reply that fails to send keeps its text for another try", async () => {
    const server = withThreads(1);
    server.force("createWikiPageComment", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const list = await within(await side()).findByRole("list", { name: "Comments" });
    await app.user.click(within(list).getByRole("button", { name: "Reply" }));
    const box = within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }) as HTMLTextAreaElement;
    await app.user.type(box, "The blue one.");
    await app.user.click(within(list).getByRole("button", { name: "Comment" }));
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(box.value).toBe("The blue one.");
  });

  test("a reply on its way can't be changed until it is sent, so nothing typed then is lost", async () => {
    const server = withThreads(1);
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const list = await within(await side()).findByRole("list", { name: "Comments" });
    await app.user.click(within(list).getByRole("button", { name: "Reply" }));
    const box = within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }) as HTMLTextAreaElement;
    await app.user.type(box, "The blue one.");
    const held = app.server.hold("createWikiPageComment");
    await app.user.click(within(list).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(box.readOnly).toBe(true));
    await app.user.type(box, " And the red.");
    expect(box.value).toBe("The blue one.");
    held.release();
    await waitFor(() =>
      expect(within(list).queryByRole("textbox", { name: "Reply to Jonas Lind" }) === null).toBe(true),
    );
  });

  test("a reply sent on one thread does not close the reply being written on another", async () => {
    const server = withThreads(2);
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const list = await within(await side()).findByRole("list", { name: "Comments" });
    const [first, second] = within(list).getAllByRole("button", { name: "Reply" });
    await app.user.click(first as HTMLElement);
    await app.user.type(within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }), "On the first.");
    const held = app.server.hold("createWikiPageComment");
    await app.user.click(within(list).getByRole("button", { name: "Comment" }));
    await app.user.click(second as HTMLElement);
    const other = within(list).getByRole("textbox", { name: "Reply to Íris Valença" }) as HTMLTextAreaElement;
    await app.user.type(other, "Still writing.");
    held.release();
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "createWikiPageComment")).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(list).getByRole("textbox", { name: "Reply to Íris Valença" }) === other).toBe(true);
    expect(other.value).toBe("Still writing.");
  });

  test("a reply draft survives remote deletion of its parent thread in a recoverable notice with copy and discard", async () => {
    FakeCollabSocket.instances = [];
    FakeCollabSocket.nextScope = "read-write";
    FakeCollabSocket.autoOpen = true;
    FakeCollabSocket.failHandshake = false;
    const server = withThreads(1);
    const app = await renderApp({
      path: NOTES,
      signedInAs: "usr_ana",
      server,
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    const panel = await side();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Version 2 published"));
    const list = await within(panel).findByRole("list", { name: "Comments" });
    await app.user.click(within(list).getByRole("button", { name: "Reply" }));
    await app.user.type(
      within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }),
      "Keep this unsent reply.",
    );

    // Parent thread is deleted remotely and announced over Hocuspocus.
    const checklist = server.wiki.pages[0];
    if (checklist !== undefined) checklist.comments = [];
    await act(async () =>
      FakeCollabSocket.instances[0]?.pushStateless("wiki/workspace_birchwood/press-checklist", {
        type: "annotations_changed",
        action: "comment_deleted",
        annotationId: "ann_t0",
      }),
    );

    expect(
      await within(panel).findByText("This comment thread was deleted. Your unsent reply was kept below."),
    ).toBeDefined();
    expect(within(panel).getByText("Keep this unsent reply.")).toBeDefined();
    expect(within(panel).queryByRole("textbox", { name: "Reply to Jonas Lind" }) === null).toBe(true);
    expect(within(panel).queryByRole("button", { name: "Comment" }) === null).toBe(true);

    let copied = "";
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    try {
      await app.user.click(within(panel).getByRole("button", { name: "Copy reply" }));
      expect(copied).toBe("Keep this unsent reply.");
      await app.user.click(within(panel).getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(within(panel).queryByText("Keep this unsent reply.") === null).toBe(true));
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
    }
  });

  test("a failed write's alert goes once a later one succeeds", async () => {
    const server = withThreads(2);
    server.force("createWikiPageComment", { kind: "error", status: 500, code: "internal" }, 1);
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const panel = await side();
    const list = await within(panel).findByRole("list", { name: "Comments" });
    const [first] = within(list).getAllByRole("button", { name: "Reply" });
    await app.user.click(first as HTMLElement);
    await app.user.type(within(list).getByRole("textbox", { name: "Reply to Jonas Lind" }), "The blue one.");
    await app.user.click(within(list).getByRole("button", { name: "Comment" }));
    expect(await within(panel).findByRole("alert")).toBeDefined();
    const [, second] = within(list).getAllByRole("button", { name: "Resolve" });
    await app.user.click(second as HTMLElement);
    await waitFor(() =>
      expect(server.wiki.pages[0]?.comments?.find((each) => each.id === "ann_t1")?.status).toBe("resolved"),
    );
    await waitFor(() => expect(within(panel).queryByRole("alert") === null).toBe(true));
  });

  test("comments and proposals that fail to load say so, and try again", async () => {
    const server = newServer();
    server.force("getWikiPageAnnotations", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
    const panel = await side();
    const alert = await within(panel).findByRole("alert");
    expect(within(alert).getByText("The comments and proposals could not be loaded.")).toBeDefined();
    server.unforce("getWikiPageAnnotations");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(panel).findByRole("region", { name: "1 proposal to review" })).toBeDefined();
  });

  test("a selection with spaces at its ends gives them to its context, so the right occurrence is found", () => {
    const picked = trimPicked(" target ", "A target Z\n\nB", "Y");
    expect(picked).toEqual({ quote: "target", before: "A target Z\n\nB ", after: " Y" });
    const body = "A target Z\n\nB target Y";
    expect(anchorFor(body, picked as NonNullable<typeof picked>).position).toBe(14);
    expect(trimPicked("   ", "a", "b") === null).toBe(true);
  });

  test("a passage written since the last publish is not taken for the same words elsewhere", () => {
    const body = "The oven is hot.";
    // "oven" picked in a new sentence of the draft: the published text has the word, not this passage.
    expect(inPublished(body, { quote: "oven", before: "The oven is hot.\n\nClean the ", after: "." })).toBe(
      false,
    );
    expect(inPublished(body, { quote: "oven", before: "The ", after: " is hot." })).toBe(true);
  });

  test("nor for the same words at the very end or start of the published text", () => {
    // Published "Clean the oven"; the draft adds "Clean the oven again on Friday." and "oven" is picked there.
    const end = { quote: "oven", before: "Clean the oven\n\nClean the ", after: " again on Friday." };
    expect(inPublished("Clean the oven", end)).toBe(false);
    // Published "Oven." then "More."; the draft adds "Check Oven." and "Oven" is picked there.
    const start = { quote: "Oven", before: "Oven.\n\nMore.\n\nCheck ", after: "." };
    expect(inPublished("Oven.\n\nMore.", start)).toBe(false);
  });

  test("a picked passage anchors where its surroundings match in the published text", () => {
    const body = "Ink: cyan.\n\nInk: magenta and more.";
    const picked = { quote: "Ink", before: "cyan.\n\n", after: ": magenta" };
    expect(anchorFor(body, picked)).toEqual({
      quote: "Ink",
      prefix: "Ink: cyan.\n\n",
      suffix: ": magenta and more.",
      position: 12,
    });
    expect(anchorFor(body, { quote: "toner", before: "x", after: "y" })).toEqual({
      quote: "toner",
      prefix: "x",
      suffix: "y",
    });
  });

  test("clicking an inline comment highlight on the 2nd occurrence opens ?about=notes focused on that thread, and resolving removes the highlight", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist === undefined) throw new Error("no page");
    const repeatedBody =
      "# Before a run\n\nCheck the valve on the left.\n\n# After\n\nInspect the valve on the right.";
    const lastVersion = checklist.versions.at(-1);
    if (lastVersion !== undefined) lastVersion.body = repeatedBody;
    const secondValve = repeatedBody.lastIndexOf("valve");
    checklist.comments = [
      {
        id: "ann_valve_2",
        agentId: null,
        anchor: anchorAt(repeatedBody, secondValve, "valve".length),
        anchorState: "ok",
        author: { type: "person", id: "usr_jonas" },
        body: "Double-check the right valve.",
        createdAt: "2026-11-14T10:00:00.000Z",
        handledAt: null,
        handledBy: null,
        parentId: null,
        status: "open",
      },
      {
        id: "ann_ambiguous",
        agentId: null,
        anchor: { quote: "valve", prefix: "", suffix: "" },
        anchorState: "ok",
        author: { type: "person", id: "usr_iris" },
        body: "Uncertain anchor stays in panel only.",
        createdAt: "2026-11-14T10:05:00.000Z",
        handledAt: null,
        handledBy: null,
        parentId: null,
        status: "open",
      },
    ];

    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(editor.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));

    // Only the 2nd occurrence ("Inspect the valve on the right.") is highlighted; ambiguous anchor has none.
    const mark = editor.querySelector<HTMLElement>('[data-annotation-id="ann_valve_2"]');
    expect(mark?.textContent).toBe("valve");
    expect(mark?.closest("p")?.textContent).toContain("Inspect the valve on the right.");

    // Clicking the inline highlight opens ?about=notes and selects/focuses the matching thread.
    fireEvent.click(mark as HTMLElement);
    await waitFor(() => expect(app.address()).toBe(NOTES));
    const panel = await side();
    await waitFor(() => {
      const thread = panel.querySelector<HTMLElement>('li[data-annotation-id="ann_valve_2"]');
      expect(thread?.getAttribute("data-selected")).toBe("true");
      expect(document.activeElement).toBe(thread);
    });
    // Both threads stay listed in the panel (including the ambiguous one without an inline highlight).
    expect(within(panel).getByText("Uncertain anchor stays in panel only.")).toBeDefined();
    expect(editor.querySelector('[data-annotation-id="ann_valve_2"]')?.getAttribute("data-active")).toBe(
      "true",
    );

    // Clicking the quote button in the panel scrolls the inline highlight into view.
    const scrolled: string[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute("data-annotation-id") ?? this.textContent ?? "");
    };
    try {
      const thread = panel.querySelector<HTMLElement>('li[data-annotation-id="ann_valve_2"]') as HTMLElement;
      await app.user.click(within(thread).getByRole("button", { name: "valve" }));
      expect(scrolled).toContain("ann_valve_2");

      // Resolving the comment removes the inline highlight while keeping the thread in the panel.
      await app.user.click(within(thread).getByRole("button", { name: "Resolve" }));
      await waitFor(() => expect(editor.querySelectorAll(".wiki-comment-mark")).toHaveLength(0));
      expect(within(panel).getByText("Double-check the right valve.")).toBeDefined();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });

  test("S5: below 40rem overlay mode, clicking an anchored comment quote closes the overlay before scrolling the passage into view", async () => {
    const server = newServer();
    const checklist = server.wiki.pages[0];
    if (checklist === undefined) throw new Error("no page");
    const lastVersion = checklist.versions.at(-1);
    const body = lastVersion?.body ?? "";
    const rollersAt = body.indexOf("Clean the rollers");
    checklist.comments = [
      {
        id: "ann_narrow_1",
        agentId: null,
        anchor: anchorAt(body, rollersAt, "Clean the rollers".length),
        anchorState: "ok",
        author: { type: "person", id: "usr_jonas" },
        body: "Check roller tension.",
        createdAt: "2026-11-14T10:00:00.000Z",
        handledAt: null,
        handledBy: null,
        parentId: null,
        status: "open",
      },
    ];

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 39.999rem)" || query === "(max-width: 1199px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    const scrolled: { id: string; inertAtScroll: boolean; dialogOpenAtScroll: boolean }[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      const id = this.getAttribute("data-annotation-id");
      if (id !== null) {
        scrolled.push({
          id,
          inertAtScroll: document.querySelector(".wiki-page__main")?.hasAttribute("inert") === true,
          dialogOpenAtScroll: screen.queryByRole("dialog", { name: "Comments and proposals" }) !== null,
        });
      }
    };

    try {
      const app = await renderApp({ path: NOTES, signedInAs: "usr_ana", server });
      const panel = await side();
      await waitFor(() =>
        expect(document.querySelector(".wiki-page__main")?.hasAttribute("inert")).toBe(true),
      );
      const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
      await waitFor(() => expect(editor.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));

      const thread = panel.querySelector<HTMLElement>('li[data-annotation-id="ann_narrow_1"]') as HTMLElement;
      await app.user.click(within(thread).getByRole("button", { name: "Clean the rollers" }));

      await waitFor(() => expect(app.address()).toBe(PAGE));
      await waitFor(() => expect(scrolled).toHaveLength(1));
      expect(scrolled[0]).toEqual({
        id: "ann_narrow_1",
        inertAtScroll: false,
        dialogOpenAtScroll: false,
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
      window.matchMedia = originalMatchMedia;
    }
  });
});
