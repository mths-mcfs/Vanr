// UI tests for the toggleable Human vs Agent provenance gutter (EN & PT-BR) and
// admin-only Wiki Git Sync access in the Wiki Index.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "../../../../test/app.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;

describe("wiki page provenance toggle (EN & PT-BR)", () => {
  test("toggles discrete Human vs Agent gutter decorations and summary counts on a mixed-author page", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(editor.textContent).toContain("Clean the rollers"));

    const toggle = screen.getByRole("button", { name: "Authorship" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "Block authorship" })).toBeNull();

    await app.user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    const bar = await screen.findByRole("region", { name: "Block authorship" });
    await waitFor(() => {
      expect(within(bar).getByText("Human: 1 block")).toBeDefined();
      expect(within(bar).getByText("Agent: 3 blocks")).toBeDefined();
    });

    // ProseMirror block gutter decorations carry discrete Human / Agent labels.
    await waitFor(() => {
      expect(editor.querySelectorAll('[data-author-kind="person"]').length).toBe(1);
      expect(editor.querySelectorAll('[data-author-kind="agent"]').length).toBe(3);
      expect(editor.querySelector('[data-provenance-label="Human"]')).not.toBeNull();
      expect(editor.querySelector('[data-provenance-label="Agent"]')).not.toBeNull();
    });

    // Toggling off removes summary and block decorations cleanly.
    await app.user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "Block authorship" })).toBeNull();
    await waitFor(() => {
      expect(editor.querySelectorAll("[data-author-kind]").length).toBe(0);
    });
  });

  test("displays full Portuguese provenance labels (Autoria, Humano, Agente)", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", languages: ["pt-BR"] });
    const editor = await screen.findByRole("textbox", { name: "Texto de Press checklist" });
    await waitFor(() => expect(editor.textContent).toContain("Clean the rollers"));

    const toggle = screen.getByRole("button", { name: "Autoria" });
    await app.user.click(toggle);

    const bar = await screen.findByRole("region", { name: "Autoria dos blocos" });
    await waitFor(() => {
      expect(within(bar).getByText("Humano: 1 bloco")).toBeDefined();
      expect(within(bar).getByText("Agente: 3 blocos")).toBeDefined();
    });
    await waitFor(() => {
      expect(editor.querySelector('[data-provenance-label="Humano"]')).not.toBeNull();
      expect(editor.querySelector('[data-provenance-label="Agente"]')).not.toBeNull();
    });
  });
});

describe("wiki index Git sync menu is strictly admin-only", () => {
  test("workspace admin can configure and trigger manual Git sync; regular member does not see it", async () => {
    const admin = await renderApp({ path: WIKI, signedInAs: "usr_ana" });
    await admin.user.click(await screen.findByRole("button", { name: "More wiki actions" }));
    const adminMenu = await screen.findByRole("menu");
    expect(within(adminMenu).getByRole("menuitem", { name: "Whiteboards" })).toBeDefined();
    await admin.user.click(within(adminMenu).getByRole("menuitem", { name: "Git sync…" }));

    const dialog = await screen.findByRole("dialog", { name: "Wiki Git sync" });
    await admin.user.type(
      within(dialog).getByLabelText("Repository URL"),
      "https://github.com/birchwood/wiki.git",
    );
    await admin.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    const syncBtn = await within(dialog).findByRole("button", { name: "Sync now" });
    await admin.user.click(syncBtn);
    expect(await within(dialog).findByText("1 restricted skipped")).toBeDefined();
    admin.unmount();

    const member = await renderApp({ path: WIKI, signedInAs: "usr_iris" });
    await member.user.click(await screen.findByRole("button", { name: "More wiki actions" }));
    const memberMenu = await screen.findByRole("menu");
    expect(within(memberMenu).getByRole("menuitem", { name: "Whiteboards" })).toBeDefined();
    expect(within(memberMenu).queryByRole("menuitem", { name: "Git sync…" })).toBeNull();
  });
});
