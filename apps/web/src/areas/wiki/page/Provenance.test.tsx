// UI tests for the toggleable Human vs Agent provenance gutter (EN & PT-BR) and
// admin-only Wiki Git Sync access in the Wiki Index.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { deriveWikiProvenance, provenanceBlockHash } from "@vanr/engine/wiki/provenance";
import { renderApp } from "../../../../test/app.tsx";
import { alignProvenanceBlocks } from "../editor/provenance.ts";

const WIKI = "/workspace/workspace_birchwood/wiki";
/** The page with its drawer open, where authorship is switched on and off. */
const PAGE = `${WIKI}/press-checklist?about=page`;

describe("wiki page provenance toggle (EN & PT-BR)", () => {
  test("toggles discrete Human vs Agent gutter decorations and summary counts on a mixed-author page", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana" });
    const editor = await screen.findByRole("textbox", { name: "Text of Press checklist" });
    await waitFor(() => expect(editor.textContent).toContain("Clean the rollers"));

    const toggle = screen.getByRole("switch", { name: "Authorship" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("region", { name: "Block authorship" }) === null).toBe(true);

    await app.user.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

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
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("region", { name: "Block authorship" }) === null).toBe(true);
    await waitFor(() => {
      expect(editor.querySelectorAll("[data-author-kind]").length).toBe(0);
    });
  });

  test("displays full Portuguese provenance labels (Autoria, Humano, Agente)", async () => {
    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", languages: ["pt-BR"] });
    const editor = await screen.findByRole("textbox", { name: "Texto de Press checklist" });
    await waitFor(() => expect(editor.textContent).toContain("Clean the rollers"));

    const toggle = screen.getByRole("switch", { name: "Autoria" });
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

  test("aligns gutter blocks by content anchor across setext headings and inserted local paragraphs without shifting", () => {
    const prov = deriveWikiProvenance([
      {
        version: 1,
        body: "Release Title\n-------------\n\nHuman intro.\n",
        author: { type: "person", id: "usr_ana" },
        createdAt: "2026-11-01T10:00:00.000Z",
      },
      {
        version: 2,
        body: "Release Title\n-------------\n\nHuman intro.\n\nAgent checklist.\n",
        author: { type: "agent", id: "agt_scout" },
        createdAt: "2026-11-02T10:00:00.000Z",
      },
    ]);
    // Setext heading is 1 block (not 2), and an unsynced inserted paragraph at index 1 MUST NOT shift Agent onto Human!
    const docBlocks = [
      { blockType: "heading" as const, textHash: provenanceBlockHash("Release Title") },
      { blockType: "paragraph" as const, textHash: provenanceBlockHash("Newly typed unsynced paragraph.") },
      { blockType: "paragraph" as const, textHash: provenanceBlockHash("Human intro.") },
      { blockType: "paragraph" as const, textHash: provenanceBlockHash("Agent checklist.") },
    ];
    const aligned = alignProvenanceBlocks(docBlocks, prov.blocks);
    expect(aligned[0]?.authorKind).toBe("person");
    expect(aligned[1]).toBeUndefined();
    expect(aligned[2]?.authorKind).toBe("person");
    expect(aligned[3]?.authorKind).toBe("agent");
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
    expect(within(memberMenu).queryByRole("menuitem", { name: "Git sync…" }) === null).toBe(true);
  });
});
