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
});
