import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../test/app.tsx";
import { decisionsServer, WORKSPACE } from "./testing.ts";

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
      pageId: "press-checklist",
      title: "Press checklist",
      body: "# Before a run\n\nClean the rollers and check the [[Ink suppliers]].\n\n## After\n\nCover the press.\nRefund misprints at half.",
      docKind: "doc",
      version: 2,
    });
  });
});
