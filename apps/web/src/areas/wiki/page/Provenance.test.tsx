// UI tests for the toggleable Human vs Agent provenance gutter (EN & PT-BR) and
// admin-only Wiki Git Sync access in the Wiki Index.
import { describe, expect, test } from "bun:test";
import { Editor as Milkdown, parserCtx } from "@milkdown/kit/core";
import { Schema } from "@milkdown/kit/prose/model";
import { EditorState } from "@milkdown/kit/prose/state";
import { screen, waitFor, within } from "@testing-library/react";
import type { WikiProvenanceBlock, WikiProvenanceBlockType } from "@vanr/contract";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { deriveWikiProvenance, provenanceBlockHash } from "@vanr/engine/wiki/provenance";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { renderApp } from "../../../../test/app.tsx";
import { FakeCollabSocket } from "../../../../test/live-socket.ts";
import { alignProvenanceBlocks, collectDocBlocks } from "../editor/provenance.ts";

const WIKI = "/workspace/workspace_birchwood/wiki";
/** The page with its drawer open, where authorship is switched on and off. */
const PAGE = `${WIKI}/press-checklist?about=page`;
const PRESS_CHECKLIST_V2 =
  "# Before a run\n\nClean the rollers and check the [[Ink suppliers]].\n\n## After\n\nCover the press.";

async function seedMarkdown(markdown: string): Promise<(doc: Y.Doc) => void> {
  const editor = await Milkdown.make().config(configureWikiMarkdown).use(wikiMarkdownPlugins).create();
  const seeded = new Y.Doc();
  try {
    editor.action((ctx) => {
      const parsed = ctx.get(parserCtx)(markdown);
      prosemirrorToYXmlFragment(parsed, seeded.getXmlFragment("prosemirror"));
    });
    const update = Y.encodeStateAsUpdate(seeded);
    return (doc: Y.Doc) => Y.applyUpdate(doc, update);
  } finally {
    seeded.destroy();
    await editor.destroy();
  }
}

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

  test("toggling provenance via PageStatusStrip syncs aria-pressed and emits zero Yjs updates in EN and pt-BR", async () => {
    const seed = await seedMarkdown(PRESS_CHECKLIST_V2);
    const locales = [
      {
        languages: ["en"],
        published: "Published (v2)",
        editorName: "Text of Press checklist",
        stripName: "Page status",
        toggleName: "Authorship",
        regionName: "Block authorship",
        humanCount: "Human: 1 block",
        agentCount: "Agent: 3 blocks",
        draftName: "Draft",
        historyBtn: /Version history/,
        historyTitle: "History of Press checklist",
        v1Btn: /Version 1/,
        firstVersion: "The first version, as it was written:",
      },
      {
        languages: ["pt-BR"],
        published: "Publicado (v2)",
        editorName: "Texto de Press checklist",
        stripName: "Status da página",
        toggleName: "Autoria",
        regionName: "Autoria dos blocos",
        humanCount: "Humano: 1 bloco",
        agentCount: "Agente: 3 blocos",
        draftName: "Rascunho",
        historyBtn: /Histórico de versões/,
        historyTitle: "Histórico de Press checklist",
        v1Btn: /Versão 1/,
        firstVersion: "A primeira versão, como foi escrita:",
      },
    ] as const;

    try {
      for (const locale of locales) {
        FakeCollabSocket.instances = [];
        FakeCollabSocket.nextScope = "read-write";
        FakeCollabSocket.autoOpen = true;
        FakeCollabSocket.seed = seed;

        const app = await renderApp({
          path: `${WIKI}/press-checklist`,
          signedInAs: "usr_ana",
          languages: [...locale.languages],
          wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
        });
        await waitFor(() => expect(screen.getByRole("status").textContent).toBe(locale.published));
        const editor = await screen.findByRole("textbox", { name: locale.editorName });
        await waitFor(() => expect(editor.textContent).toContain("Clean the rollers"));

        const sock = FakeCollabSocket.instances[0];
        expect(sock).toBeDefined();
        let syncUpdatesSent = 0;
        if (sock !== undefined) {
          const origSend = sock.send.bind(sock);
          sock.send = (data: Uint8Array | ArrayBuffer) => {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            let pos = 0;
            let nameLen = 0;
            let shift = 0;
            while (pos < bytes.length) {
              const byte = bytes[pos++] ?? 0;
              nameLen |= (byte & 0x7f) << shift;
              if ((byte & 0x80) === 0) break;
              shift += 7;
            }
            const msgType = bytes[pos + nameLen];
            const syncType = bytes[pos + nameLen + 1];
            if (msgType === 0 && syncType === 2) syncUpdatesSent += 1;
            origSend(data);
          };
        }

        const strip = screen.getByRole("toolbar", { name: locale.stripName });
        const stripToggle = within(strip).getByRole("button", { name: locale.toggleName });
        expect(stripToggle.getAttribute("aria-pressed")).toBe("false");

        await app.user.click(stripToggle);
        expect(stripToggle.getAttribute("aria-pressed")).toBe("true");
        const bar = await screen.findByRole("region", { name: locale.regionName });
        await waitFor(() => {
          expect(within(bar).getByText(locale.humanCount)).toBeDefined();
          expect(within(bar).getByText(locale.agentCount)).toBeDefined();
        });
        await waitFor(() => expect(editor.querySelectorAll("[data-author-kind]").length).toBe(4));

        await app.user.click(within(strip).getByRole("button", { name: locale.draftName }));
        const aboutSwitch = await screen.findByRole("switch", { name: locale.toggleName });
        expect(aboutSwitch.getAttribute("aria-checked")).toBe("true");
        await app.user.click(stripToggle);
        expect(stripToggle.getAttribute("aria-pressed")).toBe("false");
        expect(aboutSwitch.getAttribute("aria-checked")).toBe("false");

        await app.user.click(screen.getByRole("button", { name: locale.historyBtn }));
        const history = await screen.findByRole("dialog", { name: locale.historyTitle });
        await app.user.click(within(history).getByRole("button", { name: locale.v1Btn }));
        await within(history).findByText(locale.firstVersion);
        expect(syncUpdatesSent).toBe(0);
        app.unmount();
      }
    } finally {
      FakeCollabSocket.seed = null;
    }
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

function makeDocBlock(text: string, blockType: WikiProvenanceBlockType = "paragraph") {
  return {
    blockType,
    textHash: provenanceBlockHash(blockType === "thematic_break" ? "" : text),
  };
}

function makeProvBlock(
  index: number,
  text: string,
  authorKind: "person" | "agent",
  authorId: string,
  blockType: WikiProvenanceBlockType = "paragraph",
): WikiProvenanceBlock {
  return {
    blockIndex: index,
    blockType,
    textHash: provenanceBlockHash(blockType === "thematic_break" ? "" : text),
    startLine: index + 1,
    endLine: index + 1,
    authorKind,
    author: { type: authorKind, id: authorId },
    source: "revision",
    version: index + 1,
    updatedAt: "2026-11-01T10:00:00.000Z",
  };
}

describe("alignProvenanceBlocks and collectDocBlocks regression guards", () => {
  test("preserves leftmost-match author attribution on duplicate blocks ([A] vs [B, A1, A2] and mirror)", () => {
    const prov = [
      makeProvBlock(0, "B", "person", "usr_b"),
      makeProvBlock(1, "A", "person", "usr_a1"),
      makeProvBlock(2, "A", "agent", "agt_a2"),
    ];
    const aligned = alignProvenanceBlocks([makeDocBlock("A")], prov);
    expect(aligned).toHaveLength(1);
    expect(aligned[0]?.author.id).toBe("usr_a1");
    expect(aligned[0]?.authorKind).toBe("person");

    // Mirror case: [B, A1, A2] vs [A] must attribute the leftmost doc block A1, not A2.
    const mirror = alignProvenanceBlocks(
      [makeDocBlock("B"), makeDocBlock("A"), makeDocBlock("A")],
      [makeProvBlock(0, "A", "agent", "agt_only")],
    );
    expect(mirror[0]).toBeUndefined();
    expect(mirror[1]?.author.id).toBe("agt_only");
    expect(mirror[2]).toBeUndefined();

    // Edited first block where prov[0] collides with the first suffix block ([C, B, A] vs [B0, B1, A]).
    const collidedSuffix = alignProvenanceBlocks(
      [makeDocBlock("C"), makeDocBlock("B"), makeDocBlock("A")],
      [
        makeProvBlock(0, "B", "person", "usr_b0"),
        makeProvBlock(1, "B", "agent", "agt_b1"),
        makeProvBlock(2, "A", "person", "usr_a"),
      ],
    );
    expect(collidedSuffix[0]).toBeUndefined();
    expect(collidedSuffix[1]?.author.id).toBe("usr_b0");
    expect(collidedSuffix[2]?.author.id).toBe("usr_a");
  });

  test("handles inline edit, insert, delete, split with duplicate thematic breaks, and reorder", () => {
    const baseProv = [
      makeProvBlock(0, "Title", "person", "usr_1", "heading"),
      makeProvBlock(1, "Alpha", "person", "usr_2"),
      makeProvBlock(2, "", "agent", "agt_hr1", "thematic_break"),
      makeProvBlock(3, "Beta", "agent", "agt_3"),
      makeProvBlock(4, "", "person", "usr_hr2", "thematic_break"),
      makeProvBlock(5, "Gamma", "person", "usr_4"),
    ];

    // Inline edit of block 1 (same blockType -> 1:1 gap fill keeps usr_2; suffix keeps all attributions).
    const inlineEdited = alignProvenanceBlocks(
      [
        makeDocBlock("Title", "heading"),
        makeDocBlock("Alpha edited"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Beta"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Gamma"),
      ],
      baseProv,
    );
    expect(inlineEdited.map((b) => b?.author.id)).toEqual([
      "usr_1",
      "usr_2",
      "agt_hr1",
      "agt_3",
      "usr_hr2",
      "usr_4",
    ]);

    // Inline edit changing blockType (paragraph -> heading) must NOT carry over attribution.
    const typeChanged = alignProvenanceBlocks(
      [
        makeDocBlock("Title", "heading"),
        makeDocBlock("Alpha edited", "heading"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Beta"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Gamma"),
      ],
      baseProv,
    );
    expect(typeChanged[1]).toBeUndefined();
    expect(typeChanged[3]?.author.id).toBe("agt_3");

    // Insert a single paragraph in the middle.
    const inserted = alignProvenanceBlocks(
      [
        makeDocBlock("Title", "heading"),
        makeDocBlock("Alpha"),
        makeDocBlock("Inserted paragraph"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Beta"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Gamma"),
      ],
      baseProv,
    );
    expect(inserted.map((b) => b?.author.id)).toEqual([
      "usr_1",
      "usr_2",
      undefined,
      "agt_hr1",
      "agt_3",
      "usr_hr2",
      "usr_4",
    ]);

    // Delete a single paragraph in the middle.
    const deleted = alignProvenanceBlocks(
      [
        makeDocBlock("Title", "heading"),
        makeDocBlock("Alpha"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Gamma"),
      ],
      baseProv,
    );
    expect(deleted.map((b) => b?.author.id)).toEqual(["usr_1", "usr_2", "agt_hr1", "usr_hr2", "usr_4"]);

    // Split 1 paragraph into 2 edited paragraphs while trailing suffix has duplicate thematic breaks.
    const split = alignProvenanceBlocks(
      [
        makeDocBlock("Title", "heading"),
        makeDocBlock("Alpha part 1"),
        makeDocBlock("Alpha part 2"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Beta"),
        makeDocBlock("", "thematic_break"),
        makeDocBlock("Gamma"),
      ],
      baseProv,
    );
    expect(split.map((b) => b?.author.id)).toEqual([
      "usr_1",
      undefined,
      undefined,
      "agt_hr1",
      "agt_3",
      "usr_hr2",
      "usr_4",
    ]);

    // Reorder: swapping Alpha and Beta preserves exact LCS tie-breaking (Alpha stays matched, Beta is unmatched).
    const reordered = alignProvenanceBlocks(
      [makeDocBlock("Title", "heading"), makeDocBlock("Beta"), makeDocBlock("Alpha"), makeDocBlock("Gamma")],
      [
        makeProvBlock(0, "Title", "person", "usr_1", "heading"),
        makeProvBlock(1, "Alpha", "person", "usr_2"),
        makeProvBlock(2, "Beta", "agent", "agt_3"),
        makeProvBlock(3, "Gamma", "person", "usr_4"),
      ],
    );
    expect(reordered.map((b) => b?.author.id)).toEqual(["usr_1", undefined, "usr_2", "usr_4"]);
  });

  test("enforces the 250,000-cell cap before prefix/suffix trimming", () => {
    // 500 x 501 = 250,500 > 250,000. Even though 499 trailing blocks match as a suffix,
    // enforcing the cap before trimming keeps the linear fallback where deleting prov[1]
    // stalls the linear pointer at index 1 instead of running suffix-trimmed LCS.
    const prov501: WikiProvenanceBlock[] = [
      makeProvBlock(0, "Block 0", "person", "usr_0"),
      makeProvBlock(1, "Deleted extra", "agent", "agt_extra"),
      ...Array.from({ length: 499 }, (_, i) =>
        makeProvBlock(i + 2, `Block ${i + 1}`, "person", `usr_${i + 1}`),
      ),
    ];
    const doc500 = Array.from({ length: 500 }, (_, i) => makeDocBlock(`Block ${i}`));

    const overCap = alignProvenanceBlocks(doc500, prov501);
    expect(overCap[0]?.author.id).toBe("usr_0");
    expect(overCap[1]).toBeUndefined();
    expect(overCap[499]).toBeUndefined();

    // At the exact 500 x 500 = 250,000 boundary, LCS runs and aligns the shifted tail.
    const prov500 = prov501.slice(0, 500);
    const atCap = alignProvenanceBlocks(doc500, prov500);
    expect(atCap[0]?.author.id).toBe("usr_0");
    expect(atCap[1]?.author.id).toBe("usr_1");
    expect(atCap[498]?.author.id).toBe("usr_498");
    expect(atCap[499]).toBeUndefined();
  });

  test("collectDocBlocks caches unchanged ProseMirror nodes and updates edited nodes", () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        heading: { group: "block", content: "text*", attrs: { level: { default: 2 } } },
        hr: { group: "block" },
        text: { inline: true },
      },
    });
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.heading.create({ level: 2 }, schema.text("Overview")),
      schema.nodes.paragraph.create(null, schema.text("First paragraph")),
      schema.nodes.hr.create(),
      schema.nodes.paragraph.create(null, schema.text("Second paragraph")),
    ]);

    const first = collectDocBlocks(doc);
    expect(first.map((b) => b.blockType)).toEqual(["heading", "paragraph", "thematic_break", "paragraph"]);

    let state = EditorState.create({ doc });
    // Edit inside the first paragraph (offset = heading.nodeSize + 1)
    const paraStart = doc.child(0).nodeSize + 1;
    state = state.apply(state.tr.insertText(" edited", paraStart + "First paragraph".length));

    // Unchanged sibling nodes keep object identity; only paragraph 1 gets a new Node and hash.
    expect(state.doc.child(0)).toBe(doc.child(0));
    expect(state.doc.child(1)).not.toBe(doc.child(1));
    expect(state.doc.child(2)).toBe(doc.child(2));
    expect(state.doc.child(3)).toBe(doc.child(3));

    const second = collectDocBlocks(state.doc);
    expect(second[0]?.textHash).toBe(first[0]?.textHash);
    expect(second[1]?.textHash).toBe(provenanceBlockHash("First paragraph edited"));
    expect(second[1]?.textHash).not.toBe(first[1]?.textHash);
    expect(second[2]?.textHash).toBe(first[2]?.textHash);
    expect(second[3]?.textHash).toBe(first[3]?.textHash);
    expect(second[3]?.offset).toBe((first[3]?.offset ?? 0) + " edited".length);
  });

  test("collectDocBlocks fingerprints toggle summary + body and wiki_mention atoms to match Markdown provenance", () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "inline*" },
        toggle_summary: { content: "text*" },
        toggle: { group: "block", content: "toggle_summary block*" },
        wiki_mention: {
          group: "inline",
          inline: true,
          atom: true,
          attrs: { kind: { default: "person" }, id: { default: "" } },
        },
        text: { group: "inline", inline: true },
      },
    });
    const md = [
      "Ping @(vanr:person:usr_ana).",
      "",
      "<details><summary>Release Notes</summary>",
      "",
      "Shipped by @(vanr:agent:agt_1).",
      "",
      "</details>",
      "",
    ].join("\n");
    const prov = deriveWikiProvenance([
      {
        version: 1,
        body: md,
        author: { type: "agent", id: "agt_1" },
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    ]);
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [
        schema.text("Ping "),
        schema.nodes.wiki_mention.create({ kind: "person", id: "usr_ana" }),
        schema.text("."),
      ]),
      schema.nodes.toggle.create(null, [
        schema.nodes.toggle_summary.create(null, schema.text("Release Notes")),
        schema.nodes.paragraph.create(null, [
          schema.text("Shipped by "),
          schema.nodes.wiki_mention.create({ kind: "agent", id: "agt_1" }),
          schema.text("."),
        ]),
      ]),
    ]);
    const blocks = collectDocBlocks(doc);
    expect(blocks.map((b) => [b.blockType, b.textHash])).toEqual(
      prov.blocks.map((b) => [b.blockType, b.textHash]),
    );
    const aligned = alignProvenanceBlocks(blocks, prov.blocks);
    expect(aligned.map((b) => b?.author.id)).toEqual(["agt_1", "agt_1"]);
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
