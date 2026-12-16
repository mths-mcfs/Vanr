// How a message's text is read: blocks, fence languages, GFM tables and task lists, inline marks,
// links that open only when safe, mentions, and preserved #channel / [[wiki]] tokens.
import { describe, expect, test } from "bun:test";
import { render, within } from "@testing-library/react";
import { createElement } from "react";
import { blocksOf, inlineOf, isSafeHref, MAX_TABLE_CELLS, type MentionLookup, MessageBody } from "./body.tsx";

const mention: MentionLookup = (handle) =>
  handle === "scout" ? { name: "Scout", kind: "agent" } : undefined;

describe("a message's text", () => {
  test("splits into paragraphs, quotes, lists and fenced code", () => {
    expect(blocksOf("hi\nthere\n\n> said\n> twice\n- a\n- b\n1. one\n```\nx = 1\n```")).toEqual([
      { kind: "paragraph", lines: ["hi", "there"] },
      { kind: "quote", lines: ["said", "twice"] },
      { kind: "list", ordered: false, items: ["a", "b"] },
      { kind: "list", ordered: true, items: ["one"] },
      { kind: "code", text: "x = 1" },
    ]);
  });

  test("preserves fence language tags and supports tilde fences", () => {
    expect(blocksOf("```ts\nconst n = 1;\n```\n\n~~~diff\n-old\n+new\n~~~")).toEqual([
      { kind: "code", lang: "ts", text: "const n = 1;" },
      { kind: "code", lang: "diff", text: "-old\n+new" },
    ]);
  });

  test("an unclosed fence runs to the end, and nothing inside it is read", () => {
    expect(blocksOf("```\n**not bold**")).toEqual([{ kind: "code", text: "**not bold**" }]);
    expect(blocksOf("```python\nprint('hi')")).toEqual([
      { kind: "code", lang: "python", text: "print('hi')" },
    ]);
  });

  test("parses GFM pipe tables with alignments, escaped pipes and inline code pipes", () => {
    const md = [
      "| Service | Status | Ratio |",
      "|:--------|:------:|------:|",
      "| `a | b` | OK | 99\\% |",
      "| API \\| v2 | Ready | 100% |",
    ].join("\n");
    expect(blocksOf(md)).toEqual([
      {
        kind: "table",
        headers: ["Service", "Status", "Ratio"],
        alignments: ["left", "center", "right"],
        rows: [
          ["`a | b`", "OK", "99\\%"],
          ["API | v2", "Ready", "100%"],
        ],
      },
    ]);
  });

  test("unescapes \\| inside inline code spans in table cells per GFM spec", () => {
    const md = ["| Expr | Note |", "| --- | --- |", "| `a \\| b` | API \\| v2 |"].join("\n");
    expect(blocksOf(md)).toEqual([
      {
        kind: "table",
        headers: ["Expr", "Note"],
        alignments: [null, null],
        rows: [["`a | b`", "API | v2"]],
      },
    ]);
    const { container } = render(createElement(MessageBody, { text: md, mention }));
    expect(container.querySelector("td code")?.textContent).toBe("a | b");
  });

  test("treats unclosed backticks in table cells as literal text without swallowing following cells", () => {
    const md = ["| A | B |", "| --- | --- |", "| `unfinished | keep |", "| ``a | b`` | closed |"].join("\n");
    expect(blocksOf(md)).toEqual([
      {
        kind: "table",
        headers: ["A", "B"],
        alignments: [null, null],
        rows: [
          ["`unfinished", "keep"],
          ["``a | b``", "closed"],
        ],
      },
    ]);
  });

  test("falls back to paragraph when an expanded GFM table exceeds the cell budget", () => {
    const cols = 100;
    const header = `| ${Array.from({ length: cols }, (_, i) => `c${i}`).join(" | ")} |`;
    const delim = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
    const bodyRows = Math.floor(MAX_TABLE_CELLS / cols) + 5;
    const rows = Array.from({ length: bodyRows }, (_, i) => `| r${i} |`);
    const blocks = blocksOf([header, delim, ...rows].join("\n"));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("paragraph");
  });

  test("supports 1-col tables, pipe-free sparse body rows, and multi-backtick inline code spans", () => {
    expect(blocksOf("Header\n:---\nCell")).toEqual([
      { kind: "table", headers: ["Header"], alignments: ["left"], rows: [["Cell"]] },
    ]);
    expect(blocksOf("| A | B |\n| --- | --- |\nonly first\n| ``a ` b`` | `` `x` `` |")).toEqual([
      {
        kind: "table",
        headers: ["A", "B"],
        alignments: [null, null],
        rows: [
          ["only first", ""],
          ["``a ` b``", "`` `x` ``"],
        ],
      },
    ]);
    expect(inlineOf("``a ` b`` and `` `x` ``")).toEqual([
      { kind: "code", text: "a ` b" },
      { kind: "text", text: " and " },
      { kind: "code", text: "`x`" },
    ]);
  });

  test("terminates tables before ATX headings and thematic breaks, and never starts a table on them", () => {
    expect(blocksOf("| Topic |\n| --- |\n| Setup |\n# Next steps\nKeep | this suffix")).toEqual([
      { kind: "table", headers: ["Topic"], alignments: [null], rows: [["Setup"]] },
      { kind: "paragraph", lines: ["# Next steps", "Keep | this suffix"] },
    ]);
    expect(blocksOf("| Topic |\n| --- |\n| Setup |\n---\nKeep | this suffix")).toEqual([
      { kind: "table", headers: ["Topic"], alignments: [null], rows: [["Setup"]] },
      { kind: "paragraph", lines: ["---", "Keep | this suffix"] },
    ]);
    expect(blocksOf("| Topic |\n| --- |\n| Setup |\n***\nKeep | this suffix")).toEqual([
      { kind: "table", headers: ["Topic"], alignments: [null], rows: [["Setup"]] },
      { kind: "paragraph", lines: ["***", "Keep | this suffix"] },
    ]);
    expect(blocksOf("# Heading\n| --- |")).toEqual([{ kind: "paragraph", lines: ["# Heading", "| --- |"] }]);
  });

  test("enforces the table cell budget across all tables in one message", () => {
    const makeTable = (cols: number, rows: number) => {
      const header = `| ${Array.from({ length: cols }, (_, i) => `c${i}`).join(" | ")} |`;
      const delim = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
      const body = Array.from({ length: rows }, (_, i) => `| r${i} |`);
      return [header, delim, ...body].join("\n");
    };
    const blocks = blocksOf(`${makeTable(100, 29)}\n\n${makeTable(100, 29)}`);
    expect(blocks.map((b) => b.kind)).toEqual(["table", "paragraph"]);
  });

  test("parses ordered task lists and + bullet task lists while preserving list semantics", () => {
    const md = "1. [x] Ship\n2. [ ] Monitor\n\n+ [x] Done";
    expect(blocksOf(md)).toEqual([
      {
        kind: "taskList",
        ordered: true,
        items: [
          { checked: true, text: "Ship" },
          { checked: false, text: "Monitor" },
        ],
      },
      { kind: "taskList", items: [{ checked: true, text: "Done" }] },
    ]);
    const { container } = render(createElement(MessageBody, { text: md, mention }));
    expect(container.querySelectorAll("ol.chat-tasks--ordered input[type='checkbox']")).toHaveLength(2);
    expect(container.querySelectorAll("ul.chat-tasks input[type='checkbox']")).toHaveLength(1);
  });

  test("does not turn lines with pipes into a table without a valid delimiter row", () => {
    expect(blocksOf("a | b\nnot a delimiter")).toEqual([
      { kind: "paragraph", lines: ["a | b", "not a delimiter"] },
    ]);
  });

  test("keeps plain items and task items inside the same ordered or unordered list block", () => {
    const md = "- plain\n- [ ] open task\n- [x] done task\n* [X] uppercase done";
    expect(blocksOf(md)).toEqual([
      {
        kind: "taskList",
        items: [
          { text: "plain" },
          { checked: false, text: "open task" },
          { checked: true, text: "done task" },
          { checked: true, text: "uppercase done" },
        ],
      },
    ]);
    const mixedOrdered = "1. Preparar\n2. [x] Publicar\n3. Conferir";
    expect(blocksOf(mixedOrdered)).toEqual([
      {
        kind: "taskList",
        ordered: true,
        items: [{ text: "Preparar" }, { checked: true, text: "Publicar" }, { text: "Conferir" }],
      },
    ]);
    const { container } = render(createElement(MessageBody, { text: mixedOrdered, mention }));
    const ols = container.querySelectorAll("ol");
    expect(ols).toHaveLength(1);
    expect(ols[0]?.querySelectorAll("li")).toHaveLength(3);
    expect(ols[0]?.querySelectorAll("input[type='checkbox']")).toHaveLength(1);
  });

  test("nested marks end where they should, however many there are", () => {
    expect(inlineOf("a **b _c_** d ~~e~~ `**f**`")).toEqual([
      { kind: "text", text: "a " },
      {
        kind: "strong",
        children: [
          { kind: "text", text: "b " },
          { kind: "em", children: [{ kind: "text", text: "c" }] },
        ],
      },
      { kind: "text", text: " d " },
      { kind: "strike", children: [{ kind: "text", text: "e" }] },
      { kind: "text", text: " " },
      { kind: "code", text: "**f**" },
    ]);
    expect(inlineOf("**x** **y** **z**").filter((piece) => piece.kind === "strong")).toHaveLength(3);
  });

  test("a mention starts a word; an email address is not one", () => {
    expect(inlineOf("hey @scout, mail ana@birchwood.example")).toEqual([
      { kind: "text", text: "hey " },
      { kind: "mention", handle: "scout" },
      { kind: "text", text: ", mail ana@birchwood.example" },
    ]);
  });

  test("links: written ones and bare web addresses", () => {
    expect(inlineOf("[docs](https://vanr.test/a) and https://vanr.test/b.")).toEqual([
      { kind: "link", href: "https://vanr.test/a", children: [{ kind: "text", text: "docs" }] },
      { kind: "text", text: " and " },
      {
        kind: "link",
        href: "https://vanr.test/b",
        children: [{ kind: "text", text: "https://vanr.test/b" }],
      },
      { kind: "text", text: "." },
    ]);
  });

  test("fast-skip scanner detects bare http and https URLs inside plain spans and next to punctuation", () => {
    expect(
      inlineOf(
        "plain prose with https://vanr.test/a, (http://localhost:3000/b?x=1&y=2), <https://vanr.test/c> and http://(https://vanr.test/d)!",
      ),
    ).toEqual([
      { kind: "text", text: "plain prose with " },
      {
        kind: "link",
        href: "https://vanr.test/a",
        children: [{ kind: "text", text: "https://vanr.test/a" }],
      },
      { kind: "text", text: ", (" },
      {
        kind: "link",
        href: "http://localhost:3000/b?x=1&y=2",
        children: [{ kind: "text", text: "http://localhost:3000/b?x=1&y=2" }],
      },
      { kind: "text", text: "), <" },
      {
        kind: "link",
        href: "https://vanr.test/c",
        children: [{ kind: "text", text: "https://vanr.test/c" }],
      },
      { kind: "text", text: "> and http://(" },
      {
        kind: "link",
        href: "https://vanr.test/d",
        children: [{ kind: "text", text: "https://vanr.test/d" }],
      },
      { kind: "text", text: ")!" },
    ]);
    // Words containing "http"/"https" without a valid URL stay plain text.
    expect(inlineOf("hello http https http:// https://. plain")).toEqual([
      { kind: "text", text: "hello http https http:// https://. plain" },
    ]);
  });

  test("fast-skip scanner preserves inline parity for code spans, mentions, wikilinks, escapes and emphasis", () => {
    expect(inlineOf("")).toEqual([]);
    expect(
      inlineOf(
        "Check [[Kiln Runbook]] with (@scout) and ana@birchwood.example, mid*word*not, **bold _em_ ~~s~~**, `unclosed and \\*raw\\*",
      ),
    ).toEqual([
      { kind: "text", text: "Check [[Kiln Runbook]] with (" },
      { kind: "mention", handle: "scout" },
      { kind: "text", text: ") and ana@birchwood.example, mid*word*not, " },
      {
        kind: "strong",
        children: [
          { kind: "text", text: "bold " },
          { kind: "em", children: [{ kind: "text", text: "em" }] },
          { kind: "text", text: " " },
          { kind: "strike", children: [{ kind: "text", text: "s" }] },
        ],
      },
      { kind: "text", text: ", `unclosed and \\*raw\\*" },
    ]);
    // Nested link labels still parse inline marks and bare URLs recursively without corrupting outer state.
    expect(inlineOf("[**docs** @scout](https://vanr.test/out) then https://vanr.test/after.")).toEqual([
      {
        kind: "link",
        href: "https://vanr.test/out",
        children: [
          { kind: "strong", children: [{ kind: "text", text: "docs" }] },
          { kind: "text", text: " " },
          { kind: "mention", handle: "scout" },
        ],
      },
      { kind: "text", text: " then " },
      {
        kind: "link",
        href: "https://vanr.test/after",
        children: [{ kind: "text", text: "https://vanr.test/after" }],
      },
      { kind: "text", text: "." },
    ]);
  });

  test("URL allowlist permits only http, https and mailto and rejects XSS schemes", () => {
    expect(isSafeHref("https://vanr.test/docs")).toBe(true);
    expect(isSafeHref("http://localhost:3000")).toBe(true);
    expect(isSafeHref("mailto:ana@vanr.test")).toBe(true);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
    expect(isSafeHref("JAVASCRIPT:alert(1)")).toBe(false);
    expect(isSafeHref("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeHref("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeHref("file:///etc/passwd")).toBe(false);
    expect(isSafeHref("java\nscript:alert(1)")).toBe(false);
    expect(isSafeHref("//evil.example/x")).toBe(false);
  });

  test("renders tables, task lists, mentions, #channel, [[wiki]] and never injects raw HTML", () => {
    const text = [
      "Check #general with @scout and [[Kiln Runbook]] plus <img src=x onerror=alert(1)>.",
      "",
      "| Owner | Note | Link |",
      "|:------|:----:|-----:|",
      "| @scout | #general [[Kiln Runbook]] | [evil](javascript:alert(1)) |",
      "| Ana | <script>alert(1)</script> | [safe](https://vanr.test/ok) |",
      "",
      "- [ ] Review [[Kiln Runbook]] in #general",
      "- [x] Ping @scout",
    ].join("\n");
    const { container } = render(createElement(MessageBody, { text, mention }));

    // Zero raw HTML elements injected.
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // Only the safe link became an anchor; javascript: became plain text.
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://vanr.test/ok");
    expect(container.textContent).toContain("evil");

    // Table rendered as real semantic table with alignments and mentions/wiki/channel intact.
    const table = within(container).getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Owner" }).getAttribute("data-align")).toBe(
      "left",
    );
    expect(within(table).getByRole("columnheader", { name: "Note" }).getAttribute("data-align")).toBe(
      "center",
    );
    expect(within(table).getByRole("columnheader", { name: "Link" }).getAttribute("data-align")).toBe(
      "right",
    );
    expect(table.textContent).toContain("#general");
    expect(table.textContent).toContain("[[Kiln Runbook]]");
    expect(table.querySelector(".chat-mention")?.textContent).toBe("@scout");

    // Task list rendered with accessible read-only checkboxes.
    const boxes = within(container).getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect((boxes[0] as HTMLInputElement).checked).toBe(false);
    expect((boxes[1] as HTMLInputElement).checked).toBe(true);
    expect(container.querySelectorAll(".chat-mention")).toHaveLength(3);
  });
});
