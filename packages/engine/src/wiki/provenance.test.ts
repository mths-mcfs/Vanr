import { describe, expect, test } from "bun:test";
import { deriveWikiProvenance, splitMarkdownBlocks } from "./provenance.ts";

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

    expect(splitMarkdownBlocks(md)).toEqual([
      { blockIndex: 0, startLine: 1, endLine: 1 },
      { blockIndex: 1, startLine: 3, endLine: 4 },
      { blockIndex: 2, startLine: 6, endLine: 8 },
      { blockIndex: 3, startLine: 10, endLine: 10 },
      { blockIndex: 4, startLine: 12, endLine: 13 },
      { blockIndex: 5, startLine: 15, endLine: 17 },
    ]);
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
});
