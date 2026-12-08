import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../test/app.tsx";
import { decisionsServer, WORKSPACE } from "./testing.test.ts";

async function openGap() {
  const fake = decisionsServer();
  const app = await renderApp({
    path: `/workspace/${WORKSPACE}/decisions/dec_gap`,
    signedInAs: "usr_ana",
    server: fake.server,
  });
  await screen.findByRole("heading", { level: 1, name: "Do we refund a misprinted rush order?" });
  await app.user.type(screen.getByRole("textbox", { name: "Decision" }), "Refund half");
  return { app, ...fake };
}

const capture = () => within(screen.getByRole("group", { name: "Write it down" }));

describe("the gap resolver", () => {
  test("with nothing ticked it decides once and writes nothing else", async () => {
    const { app, state } = await openGap();
    expect(capture().getByText("Decide once: nothing else is written.")).toBeDefined();
    await app.user.type(screen.getByRole("textbox", { name: "Note" }), "One-off");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() =>
      expect(state.resolved).toEqual([
        { decisionId: "dec_gap", body: { choice: "Refund half", note: "One-off" } },
      ]),
    );
  });

  test("a precedent goes with the decision, in the scope picked", async () => {
    const { app, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Save a precedent/ }));
    expect(capture().getByText("Decide and save a precedent, together.")).toBeDefined();
    await app.user.type(
      capture().getByRole("textbox", { name: "Precedent" }),
      "Refund half of a misprinted rush job.",
    );
    await chooseOption(app, capture().getByRole("combobox", { name: "Kind" }), "Lesson");
    await app.user.type(capture().getByRole("textbox", { name: "Topic" }), "billing/refunds");
    // The item belongs to a process run: the precedent can stay with that process.
    await app.user.click(capture().getByRole("radio", { name: "This process only" }));
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)?.body).toEqual({
        choice: "Refund half",
        precedent: {
          text: "Refund half of a misprinted rush job.",
          kind: "lesson",
          path: "billing/refunds",
          scope: "process",
        },
      }),
    );
    expect(await screen.findByText("A precedent was saved with this decision.")).toBeDefined();
  });

  test("an empty precedent is held back instead of refused by the server", async () => {
    const { app, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Save a precedent/ }));
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Write the precedent, up to 4,000 characters.",
    );
    expect(state.resolved.length).toBe(0);
  });

  test("a new wiki page shows as all added, and goes with the decision", async () => {
    const { app, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    const title = capture().getByRole("textbox", { name: "Title" });
    expect((title as HTMLInputElement).value).toBe("Do we refund a misprinted rush order?");
    await app.user.clear(title);
    await app.user.type(title, "Rush refunds");
    await app.user.type(
      capture().getByRole("textbox", { name: "Text" }),
      "Refund half.{enter}Keep the proof.",
    );
    const diff = within(capture().getByRole("figure", { name: "Changes to the page" }));
    expect(diff.getByText("+2 −0")).toBeDefined();
    expect(diff.getByText("Refund half.").closest("li")?.getAttribute("data-kind")).toBe("add");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() =>
      expect(state.resolved.at(-1)?.body).toEqual({
        choice: "Refund half",
        wiki: {
          pageId: null,
          title: "Rush refunds",
          body: "Refund half.\nKeep the proof.",
          docKind: "policy",
        },
      }),
    );
  });

  test("editing a page loads its text, previews the edit as a diff, and sends the version it was made over", async () => {
    const { app, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    // No page yet: held back.
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Pick the page to edit.");

    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const text = (await capture().findByRole("textbox", { name: "Text" })) as HTMLTextAreaElement;
    await waitFor(() => expect(text.value).toContain("Clean the rollers and check"));
    expect(capture().getByText("No changes yet.")).toBeDefined();
    await app.user.type(text, "{enter}Refund misprints at half.");
    const diff = within(capture().getByRole("figure", { name: "Changes to the page" }));
    expect(diff.getByText("+1 −0")).toBeDefined();
    expect(diff.getByText("Refund misprints at half.").closest("li")?.getAttribute("data-kind")).toBe("add");
    expect(diff.getByText("Cover the press.").closest("li")?.getAttribute("data-kind")).toBe("same");

    // Both at once: one transaction writes the decision, the precedent and the page.
    await app.user.click(capture().getByRole("checkbox", { name: /Save a precedent/ }));
    await app.user.type(
      capture().getByRole("textbox", { name: "Precedent" }),
      "Misprints are refunded at half.",
    );
    expect(capture().getByText("Decide, save a precedent and write the wiki page, together.")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.length).toBe(1));
    const body = state.resolved[0]?.body;
    expect(body?.precedent).toEqual({
      text: "Misprints are refunded at half.",
      kind: "decision",
      path: null,
      scope: "sector",
    });
    expect(body?.wiki).toEqual({
      pageId: "pg_press-checklist",
      title: "Press checklist",
      body: "# Before a run\n\nClean the rollers and check the [[Ink suppliers]].\n\n## After\n\nCover the press.\nRefund misprints at half.",
      docKind: "doc",
      version: 2,
    });
  });

  test("S7/A6: while a newly picked page loads, or when it fails to, nothing of the last page is sent", async () => {
    const { app, server, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    const picker = capture().getByRole("combobox", { name: "Page to edit" });
    await chooseOption(app, picker, "Press checklist");
    await waitFor(() =>
      expect((capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement).value).toContain(
        "Clean the rollers",
      ),
    );

    const held = server.hold("getWikiPage");
    await chooseOption(app, picker, "Ink suppliers");
    expect(capture().getByText("Loading the page…")).toBeDefined();
    expect(capture().queryByRole("textbox", { name: "Text" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Pick the page to edit.");
    expect(state.resolved.length).toBe(0);
    held.release();
    // The held answer lands: the editor holds that page now.
    await waitFor(() =>
      expect((capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement).value).toBe(
        "Two suppliers in Porto.",
      ),
    );

    server.force("getWikiPage", { kind: "error", status: 404, code: "not_found" });
    await chooseOption(app, picker, "Holidays");
    expect(
      await capture().findByText("This page could not be loaded. Try again or pick another."),
    ).toBeDefined();
    expect(capture().queryByRole("textbox", { name: "Text" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect(state.resolved.length).toBe(0);
    // A12: Retry sends a fresh getWikiPage request and recovers once the page is readable.
    await app.user.click(capture().getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(capture().getByRole("textbox", { name: "Text" })).toBeDefined());
  });

  test("A7: a new page and the edit of a page keep their own drafts", async () => {
    const { app, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const text = () => capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement;
    await waitFor(() => expect(text().value).toContain("Clean the rollers"));

    // The page's text does not follow the person to a new page.
    await app.user.click(capture().getByRole("radio", { name: "A new page" }));
    expect((capture().getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe(
      "Do we refund a misprinted rush order?",
    );
    expect(text().value).toBe("");
    await app.user.type(text(), "Brand new text");

    // Nor does the new page's text go over the page.
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    expect(text().value).toContain("Clean the rollers");
    expect(text().value).not.toContain("Brand new text");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.length).toBe(1));
    expect(state.resolved[0]?.body.wiki).toMatchObject({
      pageId: "pg_press-checklist",
      title: "Press checklist",
    });
    expect(JSON.stringify(state.resolved[0]?.body.wiki)).not.toContain("Brand new text");
  });

  test("S4/A4: Reload after a stale edit reads the page again; the edit stays, made over the new version", async () => {
    const { app, server, state } = await openGap();
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const text = () => capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement;
    await waitFor(() => expect(text().value).toContain("Clean the rollers"));
    await app.user.type(text(), "{enter}Refund misprints at half.");

    // Someone saved the page meanwhile: the decision is refused and the page moves to version 3.
    server.force("resolveDecision", { kind: "error", status: 409, code: "wiki.stale_draft" });
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    const callout = await screen.findByRole("alert");
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    const last = page?.versions.at(-1);
    if (page === undefined || last === undefined) throw new Error("no press-checklist");
    page.versions.push({ ...last, version: last.version + 1, body: `${last.body}\nOil the rollers weekly.` });

    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    expect(
      await capture().findByText(
        "The page changed since you started. The changes below compare your text with its latest version.",
      ),
    ).toBeDefined();
    expect(text().value).toContain("Refund misprints at half.");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.length).toBe(1));
    expect(state.resolved[0]?.body.wiki).toMatchObject({
      pageId: "pg_press-checklist",
      version: last.version + 1,
    });
  });

  test("S10/A11: Reload refreshes untouched title and kind while flagging conflicts on fields the editor changed", async () => {
    const { app, server, state } = await openGap();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("no press-checklist");
    page.docKind = "faq_external";
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const text = () => capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement;
    await waitFor(() => expect(text().value).toContain("Clean the rollers"));
    // Body-only edit while someone else renames the page and changes its kind from faq_external to doc.
    await app.user.type(text(), "{enter}Refund misprints at half.");
    server.force("resolveDecision", { kind: "error", status: 409, code: "wiki.stale_draft" });
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    const callout = await screen.findByRole("alert");
    const last = page.versions.at(-1);
    if (last === undefined) throw new Error("no version");
    page.title = "Press rules";
    page.docKind = "doc";
    page.versions.push({ ...last, version: last.version + 1, title: "Press rules" });

    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect((capture().getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe(
        "Press rules",
      ),
    );
    expect(text().value).toContain("Refund misprints at half.");
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.length).toBe(1));
    expect(state.resolved[0]?.body.wiki).toMatchObject({
      pageId: "pg_press-checklist",
      title: "Press rules",
      docKind: "doc",
      version: last.version + 1,
    });
  });

  test("S10: Reload shows server values when the editor also changed title and kind", async () => {
    const { app, server } = await openGap();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("no press-checklist");
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const title = () => capture().getByRole("textbox", { name: "Title" }) as HTMLInputElement;
    await waitFor(() => expect(title().value).toBe("Press checklist"));
    await app.user.clear(title());
    await app.user.type(title(), "My press title");
    await chooseOption(app, capture().getByRole("combobox", { name: "Kind of page" }), "Policy");

    server.force("resolveDecision", { kind: "error", status: 409, code: "wiki.stale_draft" });
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    const callout = await screen.findByRole("alert");
    const last = page.versions.at(-1);
    if (last === undefined) throw new Error("no version");
    page.title = "Server press title";
    page.docKind = "faq_external";
    page.versions.push({ ...last, version: last.version + 1, title: "Server press title" });

    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    expect(await capture().findByText("Latest title on the page: Server press title")).toBeDefined();
    expect(capture().getByText("Latest kind on the page: Customer FAQ")).toBeDefined();
    expect(title().value).toBe("My press title");
  });

  test("S11: a failed Reload surfaces the error, blocks stale submission, and recovers on Retry", async () => {
    const { app, server, state } = await openGap();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    const last = page?.versions.at(-1);
    if (page === undefined || last === undefined) throw new Error("no press-checklist");
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    const text = () => capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement;
    await waitFor(() => expect(text().value).toContain("Clean the rollers"));
    await app.user.type(text(), "{enter}Keep my line.");

    server.force("resolveDecision", { kind: "error", status: 409, code: "wiki.stale_draft" });
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    const callout = await screen.findByRole("alert");
    server.force("getWikiPage", { kind: "error", status: 503, code: "unavailable" });
    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));

    expect(
      await capture().findByText("This page could not be loaded. Try again or pick another."),
    ).toBeDefined();
    expect(capture().queryByRole("textbox", { name: "Text" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect(state.resolved.length).toBe(0);

    page.versions.push({ ...last, version: last.version + 1, body: `${last.body}\nNew server line.` });
    await app.user.click(capture().getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(text().value).toContain("Keep my line."));
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    await waitFor(() => expect(state.resolved.length).toBe(1));
    expect(state.resolved[0]?.body.wiki).toMatchObject({
      pageId: "pg_press-checklist",
      version: last.version + 1,
    });
  });

  test("S9: if a slug is reused by a different page id on Reload, the draft is blocked from submitting to it", async () => {
    const { app, server, state } = await openGap();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("no press-checklist");
    await app.user.click(capture().getByRole("checkbox", { name: /Write it in the wiki/ }));
    await app.user.click(capture().getByRole("radio", { name: "Edit a page" }));
    await chooseOption(app, capture().getByRole("combobox", { name: "Page to edit" }), "Press checklist");
    await waitFor(() =>
      expect((capture().getByRole("textbox", { name: "Text" }) as HTMLTextAreaElement).value).toContain(
        "Clean the rollers",
      ),
    );
    server.force("resolveDecision", { kind: "error", status: 409, code: "wiki.stale_draft" });
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    const callout = await screen.findByRole("alert");
    page.id = "pg_different_page";
    await app.user.click(within(callout).getByRole("button", { name: "Reload" }));
    expect(
      await capture().findByText("A different page now uses this address. Pick another page to edit."),
    ).toBeDefined();
    expect(capture().queryByRole("textbox", { name: "Text" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Decide" }));
    expect(state.resolved.length).toBe(0);
  });
});
