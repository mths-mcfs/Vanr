import { beforeAll, describe, expect, test } from "bun:test";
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
import type { Node as PMNode, Schema } from "@milkdown/kit/prose/model";
import { Transform } from "@milkdown/kit/prose/transform";
import { ParserState, SerializerState } from "@milkdown/kit/transformer";
import { WIKI_EDITOR_SCHEMA_VERSION as ENGINE_SCHEMA_VERSION } from "../index";
import {
  configureWikiMarkdown,
  isBlockRaw,
  WIKI_EDITOR_SCHEMA_VERSION,
  wikiMarkdownPlugins,
} from "./milkdown";

// The expression isBlockRaw replaced: the oracle for what it accepts.
const OLD = /^(?:\$\$[\s\S]*?\$\$|%%[\s\S]*?%%)\s*$|<[A-Za-z][\w-]*\s[^<>]*\n[^<>]*>/;

let schema: Schema;
let parseMd: (md: string) => PMNode;
let serializeMd: (doc: PMNode) => string;

beforeAll(async () => {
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
  schema = ctx.get(schemaCtx);
  parseMd = ParserState.create(schema, remark);
  serializeMd = SerializerState.create(schema, remark);
});

describe("a raw block paragraph", () => {
  test("accepts and rejects what the old expression did", () => {
    const cases = [
      "$$\nx^2\n$$",
      "$$ a $$  \n",
      "$$$",
      "$$$$",
      "%% note\nmore %%",
      "%%%",
      "$$ open",
      '<div class="a"\n  id="b">',
      "<div\nclass>",
      "<div\n\nx>",
      "<div class=a>",
      "text <span a\nb> tail",
      "<1a b\nc>",
      "<a b\nc <d e\nf>",
      "<a b\nc",
      "< a\nb>",
      "plain paragraph",
      "",
    ];
    for (const c of cases) expect([c, isBlockRaw(c)]).toEqual([c, OLD.test(c)]);
  });

  test("agrees with the old expression on random paragraphs made of its tokens", () => {
    const tokens = ["<", ">", "a", "Z", "-", "_", "1", " ", "\n", "\t", "$$", "%%", "x", "<b ", " "];
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed;
    };
    for (let n = 0; n < 5_000; n++) {
      let s = "";
      const len = next() % 14;
      for (let i = 0; i < len; i++) s += tokens[next() % tokens.length];
      expect([s, isBlockRaw(s)]).toEqual([s, OLD.test(s)]);
    }
  });

  test("an unclosed tag over 200 thousand characters of lines is answered at once", () => {
    const text = `<a ${"x\n".repeat(100_000)}`;
    const started = performance.now();
    expect(isBlockRaw(text)).toBe(false);
    expect(isBlockRaw(`${text}>`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("wiki Milkdown schema v2 (highlight, toggle, wiki_mention)", () => {
  test("exports WIKI_EDITOR_SCHEMA_VERSION = 2 from milkdown and engine root", () => {
    expect(WIKI_EDITOR_SCHEMA_VERSION).toBe(2);
    expect(ENGINE_SCHEMA_VERSION).toBe(2);
  });

  test("highlight parses as a real ProseMirror mark with precedence over wiki_raw while preserving callouts", () => {
    const md =
      "Use ==important **bold** and *italic*== text, plus `==literal==` and \\==escaped== and a == b == c.\n\n> [!note] Callout\n> Body\n";
    const doc = parseMd(md);
    const json = JSON.stringify(doc.toJSON());

    expect(json).toContain('"type":"highlight"');
    expect(json).toContain('"type":"strong"');
    expect(json).toContain('"type":"emphasis"');
    expect(json).not.toContain('"raw":"==important');
    expect(json).toContain('"type":"wiki_raw","attrs":{"raw":"[!note]"}');

    // Text inside highlight is selectable plain text (usable for comment anchoring).
    const firstPara = doc.child(0);
    expect(firstPara.textBetween(0, firstPara.content.size)).toContain("important bold and italic");

    // Round-trip is idempotent.
    const serialized = serializeMd(doc);
    expect(serialized).toBe(md);
    expect(parseMd(serialized).eq(doc)).toBe(true);

    // Partial removal of highlight mark trims cleanly and round-trips.
    const simple = parseMd("==hello world==\n");
    const highlightType = schema.marks.highlight;
    if (!highlightType) throw new Error("missing highlight mark");
    // Remove highlight from " world" (positions 6..12 inside paragraph starting at 1).
    const cleanTrim = new Transform(simple).removeMark(6, 12, highlightType).doc;
    expect(serializeMd(cleanTrim)).toBe("==hello== world\n");
    expect(parseMd(serializeMd(cleanTrim)).eq(cleanTrim)).toBe(true);
    // Removing only "world" (leaving trailing space highlighted) still serializes cleanly without broken delimiters.
    const trailingSpace = new Transform(simple).removeMark(7, 12, highlightType).doc;
    expect(serializeMd(trailingSpace)).toBe("==hello== world\n");
    expect(parseMd(serializeMd(trailingSpace)).eq(cleanTrim)).toBe(true);

    // Mid-word partial removal round-trips too.
    const splitMid = new Transform(simple).removeMark(3, 8, highlightType).doc;
    expect(serializeMd(splitMid)).toBe("==he==llo w==orld==\n");
    expect(parseMd(serializeMd(splitMid)).eq(splitMid)).toBe(true);

    // Bold wrapping highlight parses to the same PM marks and round-trips deterministically.
    const nested = parseMd("**==bold highlight==**\n");
    const nestedOut = serializeMd(nested);
    expect(nestedOut).toBe("==**bold highlight**==\n");
    expect(parseMd(nestedOut).eq(nested)).toBe(true);
  });

  test("toggle groups <details><summary> blocks deterministically including nested and empty toggles", () => {
    const md = [
      "<details><summary>Checklist &amp; Notes</summary>",
      "",
      "- [x] Verify ==**bold** highlight==",
      "- [ ] Ping @(vanr:person:usr_1)",
      "",
      "<details><summary>Inner</summary>",
      "",
      "Nested paragraph.",
      "",
      "</details>",
      "",
      "</details>",
      "",
      "<details><summary>Empty</summary>",
      "",
      "</details>",
      "",
    ].join("\n");

    const doc = parseMd(md);
    expect(doc.childCount).toBe(2);
    expect(doc.child(0).type.name).toBe("toggle");
    expect(doc.child(0).child(0).type.name).toBe("toggle_summary");
    expect(doc.child(0).child(0).textContent).toBe("Checklist & Notes");
    expect(doc.child(0).child(1).type.name).toBe("bullet_list");
    expect(doc.child(0).child(2).type.name).toBe("toggle");
    expect(doc.child(1).type.name).toBe("toggle");
    expect(doc.child(1).childCount).toBe(1);
    expect(doc.child(1).child(0).textContent).toBe("Empty");

    const serialized = serializeMd(doc);
    expect(serialized).toBe(md);
    expect(parseMd(serialized).eq(doc)).toBe(true);
  });

  test("unclosed <details> stays ungrouped without swallowing following blocks", () => {
    const md = "<details><summary>Dangling</summary>\n\nAfter.\n";
    const doc = parseMd(md);
    expect(JSON.stringify(doc.toJSON())).not.toContain('"type":"toggle"');
    expect(doc.textContent).toContain("After.");
  });

  test("wiki_mention parses opaque entity references before normal links and ignores code and escapes", () => {
    const md = [
      "Owner @(vanr:person:usr_1), bot @(vanr:agent:agt_2), issue @(vanr:issue:iss_42).",
      "",
      "Regular [link](https://example.com), escaped \\@(vanr:person:usr_3), code `@(vanr:row:row_4)`.",
      "",
      "```txt",
      "@(vanr:base:bas_5)",
      "```",
      "",
    ].join("\n");

    const doc = parseMd(md);
    const mentions: { kind: string; id: string }[] = [];
    doc.descendants((node) => {
      if (node.type.name === "wiki_mention") {
        mentions.push({ kind: String(node.attrs.kind), id: String(node.attrs.id) });
      }
    });
    expect(mentions).toEqual([
      { kind: "person", id: "usr_1" },
      { kind: "agent", id: "agt_2" },
      { kind: "issue", id: "iss_42" },
    ]);

    const json = JSON.stringify(doc.toJSON());
    expect(json).toContain('"href":"https://example.com"');
    expect(serializeMd(doc)).toBe(md);
    expect(parseMd(serializeMd(doc)).eq(doc)).toBe(true);
  });

  test("preserves HTML comments, raw HTML blocks, inner <details open>, and deep nesting past MAX_TOGGLE_DEPTH (S1/A1/A5)", () => {
    const withHtml = [
      "Before",
      "",
      "<details><summary>A</summary>",
      "",
      "- [x] B",
      "",
      "<!-- note -->",
      "",
      "<div>abc</div>",
      "",
      "</details>",
      "",
      "After",
      "",
    ].join("\n");
    const docHtml = parseMd(withHtml);
    expect(docHtml.childCount).toBe(3);
    expect(docHtml.child(1).type.name).toBe("toggle");
    expect(serializeMd(docHtml)).toBe(withHtml);
    expect(parseMd(serializeMd(docHtml)).eq(docHtml)).toBe(true);

    // Non-canonical inner `<details open>` or `<summary class="fold">` never closes the outer canonical toggle.
    for (const innerOpen of [
      "<details open><summary>B</summary>",
      '<details><summary class="fold">B</summary>',
    ]) {
      const nested = [
        "<details><summary>A</summary>",
        "",
        innerOpen,
        "",
        "Body",
        "",
        "</details>",
        "",
        "After inside",
        "",
        "</details>",
        "",
      ].join("\n");
      const docNested = parseMd(nested);
      expect(docNested.childCount).toBe(1);
      expect(docNested.child(0).type.name).toBe("toggle");
      expect(serializeMd(docNested)).toBe(nested);
      expect(parseMd(serializeMd(docNested)).eq(docNested)).toBe(true);
    }

    // Nesting deeper than MAX_TOGGLE_DEPTH (16) stays structured up to 16 and keeps excess literal without loss.
    const depth = 24;
    const deep = `${"<details><summary>A</summary>\n\n".repeat(depth)}X\n\n${"</details>\n\n".repeat(depth)}`;
    const docDeep = parseMd(deep);
    let structuredDepth = 0;
    let cur = docDeep.firstChild;
    while (cur && cur.type.name === "toggle") {
      structuredDepth++;
      cur = cur.childCount > 1 ? cur.child(1) : null;
    }
    expect(structuredDepth).toBe(16);
    expect(serializeMd(docDeep).trim()).toBe(deep.trim());
  });

  test("handles partial highlight removal across punctuation, bold adjacent to letters, autolinks, and linear unmatched closers (S4/S7/A4)", () => {
    const highlightType = schema.marks.highlight!;
    const hyphen = parseMd("==pré-pago==\n");
    const partial = new Transform(hyphen).removeMark(1, 4, highlightType).doc;
    const serializedPartial = serializeMd(partial);
    expect(serializedPartial).toBe("pré==-pago==\n");
    expect(parseMd(serializedPartial).eq(partial)).toBe(true);

    const boldAdj = parseMd("**==bold==**s\n");
    expect(serializeMd(boldAdj)).toBe("==**bold**==s\n");
    expect(parseMd(serializeMd(boldAdj)).eq(boldAdj)).toBe(true);

    for (const urlInput of [
      "==https://example.com==\n",
      "==https://example.com==.\n",
      "==https://example.com/a?b=1==\n",
    ]) {
      const docUrl = parseMd(urlInput);
      const hrefs: string[] = [];
      let hasHighlight = false;
      docUrl.descendants((node) => {
        for (const mk of node.marks) {
          if (mk.type.name === "link") hrefs.push(String(mk.attrs.href ?? ""));
          if (mk.type.name === "highlight") hasHighlight = true;
        }
      });
      expect(hasHighlight).toBe(true);
      expect(hrefs.length).toBeGreaterThan(0);
      expect(hrefs[0]?.endsWith("==")).toBe(false);
      expect(parseMd(serializeMd(docUrl)).eq(docUrl)).toBe(true);
    }

    // Standalone URL ending in `==` (no highlight opener) keeps its `==`.
    const standalone = parseMd("https://example.com/base64==\n");
    const standaloneHrefs: string[] = [];
    standalone.descendants((node) => {
      for (const mk of node.marks)
        if (mk.type.name === "link") standaloneHrefs.push(String(mk.attrs.href ?? ""));
    });
    expect(standaloneHrefs).toEqual(["https://example.com/base64=="]);

    // Many unmatched closing `==` delimiters stay linear (O(N)).
    const t0 = performance.now();
    const unmatched = parseMd("item== ".repeat(4000));
    expect(performance.now() - t0).toBeLessThan(500);
    expect(unmatched.childCount).toBe(1);
  });

  test("preserves atom-wrapped marks/links, toggle as first block of a list item, and Unicode summary case (S3/S6/S8)", () => {
    for (const raw of [
      "==[[A]]==\n",
      "==@(vanr:person:usr_1)==\n",
      "[@(vanr:person:usr_1)](https://example.org)\n",
      "==a $math$ b==\n",
      "**@(vanr:person:usr_1)**\n",
    ]) {
      const doc = parseMd(raw);
      expect(serializeMd(doc)).toBe(raw);
      expect(parseMd(serializeMd(doc)).eq(doc)).toBe(true);
    }

    // S6: toggle opening a list item stays inside the list item on round-trip.
    const listToggle = "- <details><summary>A</summary>\n\n  B\n\n  </details>\n";
    const docList = parseMd(listToggle);
    expect(docList.childCount).toBe(1);
    expect(docList.firstChild?.type.name).toBe("bullet_list");
    expect(serializeMd(docList)).toBe(listToggle);
    expect(parseMd(serializeMd(docList)).eq(docList)).toBe(true);

    // S8: Unicode case-expanding characters like `İ` do not corrupt `<summary>`/`</summary>` offsets.
    const istanbul = "<details><summary>İstanbul</summary>\n\n- [x] B\n\n</details>\n";
    const doc1 = parseMd(istanbul);
    expect(doc1.firstChild?.firstChild?.textContent).toBe("İstanbul");
    const doc2 = parseMd(serializeMd(doc1));
    expect(doc2.firstChild?.firstChild?.textContent).toBe("İstanbul");
    expect(doc2.eq(doc1)).toBe(true);
  });

  test("escapes literal '=' adjacent to '==' on partial highlight removal while keeping plain 'a == b' unescaped (S4)", () => {
    const doc = parseMd("==x=42==\n");
    const hl = schema.marks.highlight;
    expect(hl).toBeDefined();
    if (!hl) return;
    for (const [from, to, expected] of [
      [1, 2, "x==\\=42==\n"],
      [2, 3, "==x==\\===42==\n"],
      [3, 5, "==x\\===42\n"],
      [1, 3, "x\\===42==\n"],
      [2, 5, "==x==\\=42\n"],
    ] as const) {
      const tr = new Transform(doc).removeMark(from, to, hl);
      const mdOut = serializeMd(tr.doc);
      expect(mdOut).toBe(expected);
      const reparsed = parseMd(mdOut);
      expect(reparsed.eq(tr.doc)).toBe(true);
      expect(serializeMd(reparsed)).toBe(mdOut);
    }
    expect(serializeMd(parseMd("a == b\n"))).toBe("a == b\n");
  });

  test("splits inner emphasis/strike closers before trailing '==' on highlighted GFM autolinks (S7)", () => {
    for (const [input, expectedMarks] of [
      ["==**https://example.com**==\n", ["highlight", "strong", "link"]],
      ["==*https://example.com*==\n", ["highlight", "emphasis", "link"]],
      ["==_https://example.com_==\n", ["highlight", "emphasis", "link"]],
      ["==~~https://example.com~~==\n", ["highlight", "link", "strike_through"]],
      ["==**_https://example.com_**==\n", ["highlight", "emphasis", "strong", "link"]],
    ] as const) {
      const doc = parseMd(input);
      const links: { text: string | undefined; href: unknown; marks: string[] }[] = [];
      doc.descendants((node) => {
        const link = node.marks.find((m) => m.type.name === "link");
        if (link) {
          links.push({
            text: node.text,
            href: link.attrs.href,
            marks: node.marks.map((m) => m.type.name),
          });
        }
      });
      expect(links).toEqual([
        {
          text: "https://example.com",
          href: "https://example.com",
          marks: [...expectedMarks],
        },
      ]);
      const ser = serializeMd(doc);
      expect(parseMd(ser).eq(doc)).toBe(true);
      expect(serializeMd(parseMd(ser))).toBe(ser);
    }
  });

  test("strips container continuation prefixes when opaque atom wrappers span multiple lines (S11)", () => {
    for (const raw of [
      "> **Review\n> @(vanr:person:usr_1)** today.\n",
      "> > **Review\n> > @(vanr:person:usr_1)** today.\n",
      "- **Review\n  @(vanr:person:usr_1)** today.\n",
    ]) {
      const doc = parseMd(raw);
      const ser = serializeMd(doc);
      expect(ser).toBe(raw);
      expect(parseMd(ser).eq(doc)).toBe(true);
    }
  });
});
