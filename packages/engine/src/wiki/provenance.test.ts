import { describe, expect, test } from "bun:test";
import { deriveWikiProvenance, provenanceBlockHash, splitMarkdownBlocks } from "./provenance.ts";

const HUMAN = { type: "person" as const, id: "usr_ana" };
const AGENT = { type: "agent" as const, id: "agt_scout", actingFor: "usr_ana" };
const OTHER_HUMAN = { type: "person" as const, id: "usr_beto" };

describe("splitMarkdownBlocks", () => {
  test("splits headings, paragraphs, fenced code, blockquotes, lists, and tables", () => {
    const md = [
      "# Title",
      "",
      "First paragraph line 1",
      "First paragraph line 2",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "> Quote line",
      "",
      "- Item one",
      "- Item two",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");

    expect(
      splitMarkdownBlocks(md).map(({ blockIndex, blockType, startLine, endLine }) => ({
        blockIndex,
        blockType,
        startLine,
        endLine,
      })),
    ).toEqual([
      { blockIndex: 0, blockType: "heading", startLine: 1, endLine: 1 },
      { blockIndex: 1, blockType: "paragraph", startLine: 3, endLine: 4 },
      { blockIndex: 2, blockType: "code", startLine: 6, endLine: 8 },
      { blockIndex: 3, blockType: "blockquote", startLine: 10, endLine: 10 },
      { blockIndex: 4, blockType: "list", startLine: 12, endLine: 13 },
      { blockIndex: 5, blockType: "table", startLine: 15, endLine: 17 },
    ]);
  });

  test("treats CommonMark setext headings (--- and ===) as a single heading block", () => {
    const md = [
      "Release Plan",
      "------------",
      "",
      "Sub Heading",
      "===========",
      "",
      "Body paragraph.",
      "",
      "---",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(
      blocks.map(({ blockIndex, blockType, startLine, endLine }) => [
        blockIndex,
        blockType,
        startLine,
        endLine,
      ]),
    ).toEqual([
      [0, "heading", 1, 2],
      [1, "heading", 4, 5],
      [2, "paragraph", 7, 7],
      [3, "thematic_break", 9, 9],
    ]);
    expect(blocks[0]?.textHash).toBe(provenanceBlockHash("Release Plan"));
    expect(blocks[1]?.textHash).toBe(provenanceBlockHash("Sub Heading"));
    expect(blocks[2]?.textHash).toBe(provenanceBlockHash("Body paragraph."));
  });

  test("returns empty list for blank documents", () => {
    expect(splitMarkdownBlocks("")).toEqual([]);
    expect(splitMarkdownBlocks("   \n\n\t")).toEqual([]);
  });
});

describe("deriveWikiProvenance", () => {
  test("tracks mixed human and agent revisions per line and per block", () => {
    const prov = deriveWikiProvenance([
      {
        version: 1,
        body: "# Overview\n\nHuman intro.\n\n## Details\n\nOriginal details.\n",
        author: HUMAN,
        createdAt: "2026-11-01T10:00:00.000Z",
      },
      {
        version: 2,
        body: "# Overview\n\nHuman intro.\n\n## Details\n\nAgent expanded details.\n\n- Agent bullet\n",
        author: AGENT,
        createdAt: "2026-11-02T12:00:00.000Z",
      },
    ]);

    expect(prov.version).toBe(2);
    expect(prov.hasLiveEdits).toBe(false);
    expect(prov.blocks.map((b) => [b.blockIndex, b.authorKind, b.version])).toEqual([
      [0, "person", 1], // # Overview
      [1, "person", 1], // Human intro.
      [2, "person", 1], // ## Details
      [3, "agent", 2], // Agent expanded details.
      [4, "agent", 2], // - Agent bullet
    ]);
    expect(prov.blocks[3]?.author).toEqual(AGENT);
    expect(prov.lines[0]).toMatchObject({ line: 1, authorKind: "person", version: 1, source: "revision" });
    expect(prov.lines[6]).toMatchObject({ line: 7, authorKind: "agent", version: 2, source: "revision" });
  });

  test("overlays live Hocuspocus edits without mutating untouched agent blocks", () => {
    const prov = deriveWikiProvenance(
      [
        {
          version: 1,
          body: "# Plan\n\nAgent drafted section.\n\nHuman summary.\n",
          author: AGENT,
          createdAt: "2026-11-01T10:00:00.000Z",
        },
      ],
      [
        {
          body: "# Plan\n\nAgent drafted section.\n\nHuman summary edited live.\n",
          author: OTHER_HUMAN,
          at: "2026-11-03T15:30:00.000Z",
        },
      ],
    );

    expect(prov.version).toBe(1);
    expect(prov.hasLiveEdits).toBe(true);
    expect(prov.blocks).toHaveLength(3);
    expect(prov.blocks[0]).toMatchObject({ authorKind: "agent", version: 1, source: "revision" });
    expect(prov.blocks[1]).toMatchObject({ authorKind: "agent", version: 1, source: "revision" });
    expect(prov.blocks[2]).toMatchObject({
      authorKind: "person",
      author: OTHER_HUMAN,
      version: null,
      source: "live",
      updatedAt: "2026-11-03T15:30:00.000Z",
    });
  });

  test("handles unsorted revision input and CRLF line endings cleanly", () => {
    const prov = deriveWikiProvenance([
      {
        version: 2,
        body: "Line one\r\n\r\nLine two by agent\r\n",
        author: AGENT,
        createdAt: "2026-11-02T00:00:00.000Z",
      },
      {
        version: 1,
        body: "Line one\r\n",
        author: HUMAN,
        createdAt: "2026-11-01T00:00:00.000Z",
      },
    ]);

    expect(prov.version).toBe(2);
    expect(prov.blocks.map((b) => b.authorKind)).toEqual(["person", "agent"]);
  });

  test("preserves original authorship when an unchanged paragraph moves to another position", () => {
    const prov = deriveWikiProvenance([
      {
        version: 1,
        body: "# Roadmap\n\nHuman intro paragraph.\n",
        author: HUMAN,
        createdAt: "2026-11-01T10:00:00.000Z",
      },
      {
        version: 2,
        body: "# Roadmap\n\nHuman intro paragraph.\n\nAgent drafted section line 1.\nAgent drafted section line 2.\n",
        author: AGENT,
        createdAt: "2026-11-02T12:00:00.000Z",
      },
      {
        version: 3,
        // Human moves the unchanged Agent paragraph above the Human intro paragraph without editing its text.
        body: "# Roadmap\n\nAgent drafted section line 1.\nAgent drafted section line 2.\n\nHuman intro paragraph.\n\nNew human footer.\n",
        author: OTHER_HUMAN,
        createdAt: "2026-11-03T14:00:00.000Z",
      },
    ]);

    expect(prov.blocks).toHaveLength(4);
    expect(prov.blocks[0]).toMatchObject({
      blockType: "heading",
      authorKind: "person",
      author: HUMAN,
      version: 1,
    });
    // Moved unchanged Agent block keeps Agent's original authorship and version!
    expect(prov.blocks[1]).toMatchObject({
      blockType: "paragraph",
      authorKind: "agent",
      author: AGENT,
      version: 2,
      updatedAt: "2026-11-02T12:00:00.000Z",
    });
    expect(prov.blocks[2]).toMatchObject({
      blockType: "paragraph",
      authorKind: "person",
      author: HUMAN,
      version: 1,
    });
    expect(prov.blocks[3]).toMatchObject({
      blockType: "paragraph",
      authorKind: "person",
      author: OTHER_HUMAN,
      version: 3,
    });
  });

  test("matches CommonMark blockquote lazy continuations, list delimiter separation, and indented code", () => {
    const md = [
      "> Quoted line one",
      "lazy continuation line two",
      "",
      "- bullet item one",
      "- bullet item two",
      "1. ordered item one",
      "2. ordered item two",
      "",
      "Intro paragraph before indented code.",
      "",
      "    const indented = true;",
      "    console.log(indented);",
      "",
      "> Quote before heading",
      "## Next Heading",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => ({ type: b.blockType, start: b.startLine, end: b.endLine }))).toEqual([
      { type: "blockquote", start: 1, end: 2 },
      { type: "list", start: 4, end: 5 },
      { type: "list", start: 6, end: 7 },
      { type: "paragraph", start: 9, end: 9 },
      { type: "code", start: 11, end: 12 },
      { type: "blockquote", start: 14, end: 14 },
      { type: "heading", start: 15, end: 15 },
    ]);
  });

  test("Round 3 P2 #5: matches CommonMark parser on indented code inside blockquotes and two-space headings after multi-digit lists", () => {
    const md = [
      ">     indented code in quote",
      "unquoted paragraph after code in quote",
      "",
      "10. Tenth list item",
      "  ## Two-space heading after 10.",
      "",
      "10. Nested list item",
      "    ## Four-space heading inside 10.",
      "",
      "$$",
      "x^2 + y^2 = z^2",
      "$$",
      "",
      "[ref]: https://example.com",
      "",
      "<br />",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => ({ type: b.blockType, start: b.startLine, end: b.endLine }))).toEqual([
      { type: "blockquote", start: 1, end: 1 },
      { type: "paragraph", start: 2, end: 2 },
      { type: "list", start: 4, end: 4 },
      { type: "heading", start: 5, end: 5 },
      { type: "list", start: 7, end: 8 },
      { type: "paragraph", start: 10, end: 12 },
      { type: "paragraph", start: 14, end: 14 },
      { type: "paragraph", start: 16, end: 16 },
    ]);
  });
});
