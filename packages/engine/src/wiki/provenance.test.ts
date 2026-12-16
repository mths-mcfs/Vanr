import { describe, expect, test } from "bun:test";
import {
  Editor,
  config as milkdownConfig,
  init as milkdownInit,
  parser as milkdownParser,
  schema as milkdownSchema,
  remarkCtx,
  schemaCtx,
} from "@milkdown/kit/core";
import { Clock, Container, Ctx } from "@milkdown/kit/ctx";
import * as commonmarkPreset from "@milkdown/kit/preset/commonmark";
import * as gfmPreset from "@milkdown/kit/preset/gfm";
import { ParserState } from "@milkdown/kit/transformer";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "./milkdown.ts";
import { deriveWikiProvenance, provenanceBlockHash, splitMarkdownBlocks } from "./provenance.ts";
import { extractProseBlockText, proseNodeBlockType } from "./provenance-hash.ts";
import { VAULT_NOTES } from "./vault-fixture.ts";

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

describe("splitMarkdownBlocks CommonMark/GFM/wikiSyntax parity", () => {
  test("handles setext heading vs thematic break precedence and link reference definitions as blocks", () => {
    const md = [
      "Multi-line",
      "Setext Title",
      "---",
      "",
      "Para before spaced break",
      "- - -",
      "",
      '[ref]: https://example.com "Title"',
      "---",
      "",
      "[ref2]: https://example.com",
      "===",
      "",
      "Use [full][ref], [ref][], [ref], [*bold*][ref], and [*bold*][undef].",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => [b.blockIndex, b.blockType, b.startLine, b.endLine])).toEqual([
      [0, "heading", 1, 3],
      [1, "paragraph", 5, 5],
      [2, "thematic_break", 6, 6],
      [3, "paragraph", 8, 8],
      [4, "thematic_break", 9, 9],
      [5, "paragraph", 11, 11],
      [6, "paragraph", 12, 12],
      [7, "paragraph", 14, 14],
    ]);
    expect(blocks[0]?.textHash).toBe(provenanceBlockHash("Multi-line Setext Title"));
    expect(blocks[3]?.textHash).toBe(provenanceBlockHash('[ref]: https://example.com "Title"'));
    expect(blocks[5]?.textHash).toBe(provenanceBlockHash("[ref2]: https://example.com"));
    expect(blocks[6]?.textHash).toBe(provenanceBlockHash("==="));
    expect(blocks[7]?.textHash).toBe(
      provenanceBlockHash("Use [full][ref], [ref][], [ref], [*bold*][ref], and [bold][undef]."),
    );
  });

  test("suppresses lazy blockquote continuation after fences, headings, indented code, and blank quote lines", () => {
    const md = [
      "> Quoted line",
      "lazy continuation",
      "",
      "> # Heading in quote",
      "after heading",
      "",
      "> ```",
      "> code",
      "> ```",
      "after fence",
      "",
      ">     indented code",
      "after indented",
      "",
      "> quote",
      ">",
      "after blank quote line",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["blockquote", 1, 2],
      ["blockquote", 4, 4],
      ["paragraph", 5, 5],
      ["blockquote", 7, 9],
      ["paragraph", 10, 10],
      ["blockquote", 12, 12],
      ["paragraph", 13, 13],
      ["blockquote", 15, 16],
      ["paragraph", 17, 17],
    ]);
  });

  test("separates list delimiters and honors multi-digit list content indentation", () => {
    const md = [
      "- dash",
      "* star",
      "+ plus",
      "1. dot",
      "2) paren",
      "",
      "10. Tenth item",
      "  ## Two-space heading outside 10.",
      "",
      "10. Nested tenth",
      "    ## Four-space heading inside 10.",
      "",
      "Paragraph",
      "2. does not interrupt paragraph",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["list", 1, 1],
      ["list", 2, 2],
      ["list", 3, 3],
      ["list", 4, 4],
      ["list", 5, 5],
      ["list", 7, 7],
      ["heading", 8, 8],
      ["list", 10, 11],
      ["paragraph", 13, 14],
    ]);
  });

  test("handles GFM tables with escaped pipes, wikilink aliases, and code spans", () => {
    const md = [
      "| Name | Link | Code |",
      "| :--- | :---: | ---: |",
      "| a \\| b | [[Target\\|Alias]] | `x \\| y` |",
      "| c | [[Page|Label]] | **bold** |",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      blockIndex: 0,
      blockType: "table",
      startLine: 1,
      endLine: 4,
      textHash: provenanceBlockHash("Name Link Code a | b Alias x | y c [[Page Label]] bold"),
    });
  });

  test("strips GFM task checkboxes and handles GFM footnote definitions and inline references", () => {
    const md = [
      "- [x] Done",
      "- [X] Upper",
      "- [ ] Open",
      "- [x]",
      "  - [ ] Nested",
      "",
      "See[^1] and [^missing].",
      "",
      "[^1]: Footnote body.",
      "",
      "    Second footnote paragraph.",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["list", 1, 5],
      ["paragraph", 7, 7],
      ["paragraph", 9, 11],
    ]);
    expect(blocks[0]?.textHash).toBe(provenanceBlockHash("Done Upper Open [x] Nested"));
    expect(blocks[1]?.textHash).toBe(provenanceBlockHash("See and [^missing]."));
    expect(blocks[2]?.textHash).toBe(provenanceBlockHash("Footnote body. Second footnote paragraph."));
  });

  test("handles HTML blocks 1..7, lone <br />, isBlockRaw, inline HTML, autolinks, wikiLinks, and CommonMark 6.2 emphasis", () => {
    const md = [
      "<pre>\npre text\n</pre>",
      "",
      "<!-- html comment -->",
      "",
      '<div class="box">\nhello\n</div>',
      "",
      "<br />",
      "",
      "$$",
      "a + b = c",
      "$$",
      "",
      "%%",
      "multi-line comment",
      "%%",
      "",
      'hello <span class="a"\n  id="b">raw</span>',
      "",
      "Visit <https://example.com> or <user@example.com> and <kbd>Ctrl</kbd>+<kbd>K</kbd>.",
      "",
      "Links [[Target|Alias]] ![[Embed|300]] \\[[escaped]] and ***a* b** foo_bar_baz *foo _bar* baz_ ~~del~~ ~one~.",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => b.blockType)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect(blocks[0]?.textHash).toBe(provenanceBlockHash(""));
    expect(blocks[1]?.textHash).toBe(provenanceBlockHash(""));
    expect(blocks[2]?.textHash).toBe(provenanceBlockHash(""));
    expect(blocks[3]?.textHash).toBe(provenanceBlockHash("<br />"));
    expect(blocks[4]?.textHash).toBe(provenanceBlockHash("$$ a + b = c $$"));
    expect(blocks[5]?.textHash).toBe(provenanceBlockHash("%% multi-line comment %%"));
    expect(blocks[6]?.textHash).toBe(provenanceBlockHash('hello <span class="a" id="b">raw</span>'));
    expect(blocks[7]?.textHash).toBe(
      provenanceBlockHash("Visit https://example.com or user@example.com and Ctrl+K."),
    );
    expect(blocks[8]?.textHash).toBe(
      provenanceBlockHash("Links Alias 300 \\[[escaped]] and a b foo_bar_baz foo _bar baz_ del one."),
    );
  });

  test("matches Milkdown headless remark/ProseMirror 1-to-1 across all 25 vault fixture notes and container boundaries", async () => {
    const presets = new Set([...commonmarkPreset.commonmark, ...gfmPreset.gfm]);
    const parsing = new Set([
      ...commonmarkPreset.schema,
      ...gfmPreset.schema,
      ...commonmarkPreset.remarkInlineLinkPlugin,
      ...commonmarkPreset.remarkPreserveEmptyLinePlugin,
      ...commonmarkPreset.remarkHtmlTransformer,
      ...commonmarkPreset.remarkLineBreak,
      ...commonmarkPreset.remarkMarker,
      ...commonmarkPreset.remarkAddOrderInListPlugin,
      ...gfmPreset.remarkGFMPlugin,
    ]);
    const ctx = new Ctx(new Container(), new Clock());
    const plugins = [
      milkdownSchema,
      milkdownParser,
      milkdownInit(Editor.make()),
      milkdownConfig(configureWikiMarkdown),
      ...wikiMarkdownPlugins.filter((p) => !presets.has(p) || parsing.has(p)),
    ];
    const runners = plugins.map((p) => p(ctx));
    await Promise.all(runners.map((run) => run()));
    const remark = ctx.get(remarkCtx);
    const parseFromTree = ParserState.create(ctx.get(schemaCtx), {
      parse: (tree: unknown) => tree,
      runSync: (tree: unknown) => tree,
    } as never);

    const assertMatchesMilkdown = (md: string) => {
      const actual = splitMarkdownBlocks(md);
      const norm = md.replace(/\r\n?/g, "\n");
      if (norm.trim() === "") {
        expect(actual).toEqual([]);
        return actual;
      }
      const lineCount = norm.split(/(?<=\n)/).length;
      const tree = remark.runSync(remark.parse(norm), norm) as {
        children?: { position?: { start?: { line?: number }; end?: { line?: number } } }[];
      };
      const children = tree.children ?? [];
      const pmDoc = parseFromTree(tree as never);
      expect(pmDoc).not.toBeNull();
      if (!pmDoc) return actual;
      expect(pmDoc.childCount).toBe(children.length);
      expect(actual).toHaveLength(children.length);

      let prevEndLine = 0;
      for (let i = 0; i < children.length; i++) {
        const astNode = children[i];
        const pmNode = pmDoc.child(i);
        const s = astNode?.position?.start?.line;
        const e = astNode?.position?.end?.line;
        const startLine =
          typeof s === "number"
            ? Math.max(1, Math.min(s, lineCount))
            : Math.max(1, Math.min(prevEndLine + 1, lineCount));
        const endLine = typeof e === "number" ? Math.max(startLine, Math.min(e, lineCount)) : startLine;
        prevEndLine = endLine;
        const blockType = proseNodeBlockType(pmNode.type.name);
        const text = blockType === "thematic_break" ? "" : extractProseBlockText(pmNode);
        expect(actual[i]).toEqual({
          blockIndex: i,
          blockType,
          startLine,
          endLine,
          textHash: provenanceBlockHash(text),
        });
      }
      return actual;
    };

    for (const note of VAULT_NOTES) {
      assertMatchesMilkdown(note.text);
    }

    // S1: table inside blockquote closes when line exits blockquote; link def stays separate and resolves ref.
    const tableExitBlocks = assertMatchesMilkdown(
      "> A | B\n> --- | ---\n> a | b\n[ref]: /url\n\nVeja [*texto*][ref].",
    );
    expect(tableExitBlocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["blockquote", 1, 3],
      ["paragraph", 4, 4],
      ["paragraph", 6, 6],
    ]);
    expect(tableExitBlocks[2]?.textHash).toBe(provenanceBlockHash("Veja [*texto*][ref]."));

    // S1: ordered list starting with 2. after a blockquote does not lazily continue the blockquote.
    const listAfterBqBlocks = assertMatchesMilkdown("> A\n2. B");
    expect(listAfterBqBlocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["blockquote", 1, 1],
      ["list", 2, 2],
    ]);

    // Schema v2: toggle blocks, highlight marks (combined with bold), and opaque wiki_mention hashes match Milkdown 1-to-1.
    const v2Doc = [
      "Before ==**bold** highlight== and @(vanr:person:usr_ana).",
      "",
      "<details><summary>Release Steps</summary>",
      "",
      "- [x] Ship ==feature== with @(vanr:agent:agt_1)",
      "- [ ] Update [[Guide|the guide]]",
      "",
      "</details>",
      "",
      "> [!note] Callout",
      "> Still a raw atom.",
      "",
      "After [link](https://example.com) and \\@(vanr:person:usr_esc).",
    ].join("\n");
    const v2Blocks = assertMatchesMilkdown(v2Doc);
    expect(v2Blocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
      ["paragraph", 1, 1],
      ["toggle", 3, 8],
      ["blockquote", 10, 11],
      ["paragraph", 13, 13],
    ]);

    // Changing a mention ID or toggle summary changes the block textHash (F10 + F12).
    const swappedMention = assertMatchesMilkdown(v2Doc.replace("usr_ana", "usr_jo"));
    expect(swappedMention[0]?.textHash).not.toBe(v2Blocks[0]?.textHash);
    const renamedSummary = assertMatchesMilkdown(v2Doc.replace("Release Steps", "Deploy Steps"));
    expect(renamedSummary[1]?.textHash).not.toBe(v2Blocks[1]?.textHash);

    // Round 2 parity checks: A1 non-canonical nested details, A5 depth cap, S3 atom marks, S4/S7 highlights, S8 Turkish İ.
    for (const sample of [
      [
        "<details><summary>A</summary>",
        "",
        "<details open><summary>B</summary>",
        "",
        "Body",
        "",
        "</details>",
        "",
        "After inside",
        "",
        "</details>",
      ].join("\n"),
      "<details><summary>İstanbul</summary>\n\n- [x] B\n\n</details>",
      "==[[A]]==\n\n==@(vanr:person:usr_1)==\n\n[@(vanr:person:usr_1)](https://example.org)\n\n==a $math$ b==",
      "**==bold==**s\n\n==**bold**==s\n\npré==-pago==\n\n==https://example.com==\n\n==https://example.com==.",
      `${"<details><summary>A</summary>\n\n".repeat(20)}X\n\n${"</details>\n\n".repeat(20)}`,
      // Round 3 parity checks: S4 literal '=' adjacent to '==', S7 styled autolinks, S11 multi-line opaque blockquote, S12 #tag/block-id boundaries.
      "==x=42==\n\nx==\\=42==\n\n==x==\\===42==\n\n==x\\===42\n\nx\\===42==\n\n==x==\\=42",
      "==**https://example.com**==\n\n==*https://example.com*==\n\n==_https://example.com_==\n\n==~~https://example.com~~==\n\n==**_https://example.com_**==",
      "> **Review\n> @(vanr:person:usr_1)** today.\n\n> > **Review\n> > @(vanr:person:usr_1)** today.",
      "==**#bug**==\n\n==`#bug`==\n\n==`code`#bug==\n\n==foo#bug==\n\n==*foo*#bug==\n\n==[#bug](https://example.com)==\n\n==[x](https://example.com)#bug==\n\n==**foo ^b1**==",
    ]) {
      assertMatchesMilkdown(sample);
    }

    // S12: human `==**#bug**==` followed by agent `#bug` keeps distinct hashes and authorship.
    const prov = deriveWikiProvenance([
      {
        version: 1,
        body: "==**#bug**==",
        author: { type: "person", id: "u1" },
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        version: 2,
        body: "==**#bug**==\n\n#bug",
        author: { type: "agent", id: "a1" },
        createdAt: "2026-01-02T00:00:00Z",
      },
    ]);
    expect(prov.blocks).toHaveLength(2);
    expect(prov.blocks[0]?.author).toEqual({ type: "person", id: "u1" });
    expect(prov.blocks[1]?.author).toEqual({ type: "agent", id: "a1" });
    expect(prov.blocks[0]?.textHash).not.toBe(prov.blocks[1]?.textHash);
  });

  test("stays linear on adversarial emphasis and link reference definition inputs", () => {
    // Warm up once before measuring linear-time bounds.
    splitMarkdownBlocks("*a ".repeat(64) + " b*".repeat(64));
    splitMarkdownBlocks("[r]: /url\n".repeat(64));

    const starInput = "*a ".repeat(8000) + " b*".repeat(8000);
    const tStar = performance.now();
    const starBlocks = splitMarkdownBlocks(starInput);
    const starMs = performance.now() - tStar;
    expect(starBlocks).toHaveLength(1);
    expect(starMs).toBeLessThan(50);

    const underInput = "_a ".repeat(8000) + " b_".repeat(8000);
    const tUnder = performance.now();
    const underBlocks = splitMarkdownBlocks(underInput);
    const underMs = performance.now() - tUnder;
    expect(underBlocks).toHaveLength(1);
    expect(underMs).toBeLessThan(50);

    const refInput = "[r]: /url\n".repeat(8000);
    const tRef = performance.now();
    const refBlocks = splitMarkdownBlocks(refInput);
    const refMs = performance.now() - tRef;
    expect(refBlocks).toHaveLength(8000);
    expect(refMs).toBeLessThan(50);

    // A7: alternating images and links scale linearly instead of scanning all prior atoms per link.
    splitMarkdownBlocks("![i](p) [a](b) ".repeat(256));
    const linkAtomInput = "![i](p) [a](b) ".repeat(16000);
    const tLink = performance.now();
    const linkBlocks = splitMarkdownBlocks(linkAtomInput);
    const linkMs = performance.now() - tLink;
    expect(linkBlocks).toHaveLength(1);
    expect(linkMs).toBeLessThan(250);
  });

  test("preserves Object.prototype entity names without throwing and handles deeply nested blockquotes without stack overflow", () => {
    const entityBlocks = splitMarkdownBlocks("&constructor; &toString; &valueOf;");
    expect(entityBlocks).toHaveLength(1);
    expect(entityBlocks[0]?.textHash).toBe(provenanceBlockHash("&constructor; &toString; &valueOf;"));

    const deepBlocks = splitMarkdownBlocks(">".repeat(32000));
    expect(deepBlocks).toEqual([
      {
        blockIndex: 0,
        blockType: "blockquote",
        startLine: 1,
        endLine: 1,
        textHash: provenanceBlockHash(""),
      },
    ]);
  });
});
