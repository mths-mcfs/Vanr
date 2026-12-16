// The server's md ↔ editor ↔ Yjs converter (the same schema as the browser).
import { describe, expect, test } from "bun:test";
import { Fragment, Slice } from "@milkdown/kit/prose/model";
import { Transform } from "@milkdown/kit/prose/transform";
import { splitFrontmatter } from "@vanr/engine/wiki/frontmatter";
import { WIKI_EDITOR_SCHEMA_VERSION } from "@vanr/engine/wiki/milkdown";
import { VAULT_NOTES } from "@vanr/engine/wiki/vault-fixture";
import * as Y from "yjs";
import { readSchemaVersion, wikiMarkdown, YFRAGMENT, YMETA } from "../src/wiki-md";

describe("wiki-md", () => {
  test("creates without leaving window/document in the process", async () => {
    await wikiMarkdown();
    expect(typeof (globalThis as Record<string, unknown>).window).toBe("undefined");
    expect(typeof (globalThis as Record<string, unknown>).document).toBe("undefined");
  });

  test("test vault: md → editor → md without changing any block (with preservation)", async () => {
    const md = await wikiMarkdown();
    for (const note of VAULT_NOTES) {
      const { body } = splitFrontmatter(note.text);
      expect({ path: note.path, out: md.serializePreserving(md.parse(body), body) }).toEqual({
        path: note.path,
        out: body,
      });
    }
  });

  test("atoms: links, embeds, tags, highlight, comment, callout and block id come back the same", async () => {
    const md = await wikiMarkdown();
    const src =
      "See [[A|a]] and ![[img.png|300]] with #tag and ==ok== %%hidden%% end ^block-1\n\n> [!note] Title\n> body\n";
    expect(md.serialize(md.parse(src))).toBe(src);
    const json = JSON.stringify(md.parse(src).toJSON());
    expect(json).toContain('"wiki_link"');
    expect(json).toContain('"wiki_raw"');
  });

  test("editing one block preserves the original text of the others", async () => {
    const md = await wikiMarkdown();
    const base = "* one\n* two\n\nText __strong__ here.\n\nAnother paragraph.\n";
    const doc = md.parse(base);
    // Replaces only the last paragraph, as the editor would.
    const last = doc.child(doc.childCount - 1);
    const { schema } = md;
    const para = schema.nodes.paragraph?.create(null, schema.text("Changed."));
    if (!para) throw new Error("no paragraph in the schema");
    const edited = doc.replace(
      doc.content.size - last.nodeSize,
      doc.content.size,
      new Slice(Fragment.from(para), 0, 0),
    );
    expect(md.serialize(edited)).toBe("- one\n- two\n\nText __strong__ here.\n\nChanged.\n");
    expect(md.serializePreserving(edited, base)).toBe("* one\n* two\n\nText __strong__ here.\n\nChanged.\n");
  });

  test("preservation guard: neighbouring lists do not merge", async () => {
    const md = await wikiMarkdown();
    // Base with one list; the new document has a new list before it, separate.
    const base = "- b\n";
    const doc = md.parse("- a\n\n* b\n");
    expect(doc.childCount).toBe(2);
    const out = md.serializePreserving(doc, base);
    expect(md.parse(out).childCount).toBe(2);
  });

  test("Yjs: preserves unchanged table formatting", async () => {
    const md = await wikiMarkdown();
    const base =
      "Antes.\n\n| Item | Onde |\n| --- | --- |\n| Chave | Bancada 2 |\n\n" +
      "![npm](https://img.shields.io/npm/v/x.svg) and see [[Vacation]]\n";
    // The table does not lose its "no alignment" in Yjs (it used to come back as :---).
    const table = md.fromYDoc(md.toYDoc("| a | b |\n| --- | --- |\n"));
    expect(md.serialize(table)).toBe("| a | b |\n| - | - |\n");
    // Blocks that survive Yjs keep their original formatting.
    expect(md.serializePreserving(md.fromYDoc(md.toYDoc(base)), base)).toBe(base);
    // Editing only the first paragraph through the live session, the rest stays as it was.
    const ydoc = md.toYDoc(base);
    md.replaceYContent(ydoc, base.replace("Antes.", "Depois."));
    expect(md.serializePreserving(md.fromYDoc(ydoc), base)).toBe(base.replace("Antes.", "Depois."));
    for (const note of VAULT_NOTES) {
      const { body } = splitFrontmatter(note.text);
      const doc = md.fromYDoc(md.toYDoc(body));
      expect(md.serialize(md.parse(md.serializePreserving(doc, body)))).toBe(md.serialize(doc));
    }
  });

  test("Yjs: md → Y.Doc → md and a minimal swap keeps the block intact", async () => {
    const md = await wikiMarkdown();
    const ydoc = md.toYDoc("# T\n\nOne.\n\nTwo.\n");
    expect(md.serialize(md.fromYDoc(ydoc))).toBe("# T\n\nOne.\n\nTwo.\n");
    const first = ydoc.getXmlFragment(YFRAGMENT).get(1);
    md.replaceYContent(ydoc, "# T\n\nOne.\n\nThree.\n");
    expect(md.serialize(md.fromYDoc(ydoc))).toBe("# T\n\nOne.\n\nThree.\n");
    // The paragraph "One." is the same Yjs item (it was not deleted and recreated).
    expect(ydoc.getXmlFragment(YFRAGMENT).get(1)).toBe(first);
    expect(first instanceof Y.XmlElement).toBe(true);
  });
});

test("preservation respects deliberate mark removal from images and atoms", async () => {
  const md = await wikiMarkdown();
  for (const [base, mark] of [
    ["[![alt](https://img.test/a.png)](https://target.test/)\n", "link"],
    ["**[[A]]**\n", "strong"],
  ] as const) {
    const doc = md.parse(base);
    const edited = new Transform(doc).removeMark(0, doc.content.size, md.schema.marks[mark]).doc;
    expect(md.serializePreserving(edited, base)).toBe(md.serialize(edited));
  }
});

describe("wiki-md schema v2 (toggle, highlight, wiki_mention)", () => {
  const V2_DOC = [
    "Intro with ==**bold** highlight==, @(vanr:person:usr_1), and [docs](https://example.com).",
    "",
    "<details><summary>Release checklist</summary>",
    "",
    "- [x] Verify ==marked item== with @(vanr:agent:agt_2)",
    "- [ ] Review [[Guide|the guide]]",
    "",
    "</details>",
    "",
    "| Item | Owner |",
    "| --- | --- |",
    "| Deploy | @(vanr:issue:iss_7) |",
    "",
    "> [!note] Heads up",
    "> Keep callouts as raw atoms.",
    "",
  ].join("\n");

  test("idempotent md -> PM -> Yjs -> PM -> md round-trip with zero Yjs updates on read", async () => {
    const md = await wikiMarkdown();
    const ydoc = md.toYDoc(V2_DOC);
    const updates: Uint8Array[] = [];
    ydoc.on("update", (u: Uint8Array) => updates.push(u));

    const fromY = md.fromYDoc(ydoc);
    expect(updates).toEqual([]);
    expect(md.serializePreserving(fromY, V2_DOC)).toBe(V2_DOC);

    // Re-applying canonical serialization through replaceYContent produces zero spurious mutations on second pass.
    const serialized = md.serialize(fromY);
    expect(md.parse(serialized).eq(fromY)).toBe(true);
    expect(md.serialize(md.fromYDoc(md.toYDoc(serialized)))).toBe(serialized);
  });

  test("editing after a toggle preserves the toggle block verbatim via shared topBlocks grouping", async () => {
    const md = await wikiMarkdown();
    const base =
      "* one\n\n<details><summary>Keep me</summary>\n\n- [x] Done\n\n</details>\n\nTrailing line.\n";
    const ydoc = md.toYDoc(base);
    md.replaceYContent(ydoc, base.replace("Trailing line.", "Updated trailing line."));
    expect(md.serializePreserving(md.fromYDoc(ydoc), base)).toBe(
      "* one\n\n<details><summary>Keep me</summary>\n\n- [x] Done\n\n</details>\n\nUpdated trailing line.\n",
    );
  });

  test("legacy v1 Yjs draft with wiki_raw ==highlight== still serializes without data loss", async () => {
    const md = await wikiMarkdown();
    const legacy = new Y.Doc();
    const para = new Y.XmlElement("paragraph");
    const raw = new Y.XmlElement("wiki_raw");
    raw.setAttribute("raw", "==legacy mark==");
    para.insert(0, [new Y.XmlText("Keep "), raw, new Y.XmlText(" intact.")]);
    legacy.getXmlFragment(YFRAGMENT).push([para]);

    const serialized = md.serialize(md.fromYDoc(legacy));
    expect(serialized).toBe("Keep ==legacy mark== intact.\n");
    expect(JSON.stringify(md.parse(serialized).toJSON())).toContain('"type":"highlight"');
  });

  test("preserves toggle HTML/comments, non-canonical nested details, 3000-deep toggles, atom marks, and list-item toggles through Yjs (S1/A1/A5/S3/S6/S8)", async () => {
    const md = await wikiMarkdown();
    const save = (s: string) => md.serializePreserving(md.fromYDoc(md.toYDoc(s)), s);

    // S1 + A1: comments, raw HTML, and non-canonical `<details open>` inside a canonical toggle.
    const withComment =
      "Before\n\n<details><summary>A</summary>\n\n- [x] B\n\n<!-- note -->\n\n</details>\n\nAfter\n";
    expect(save(withComment)).toBe(withComment);
    const editedBefore = withComment.replace("Before", "Before edited");
    const ydocComment = md.toYDoc(withComment);
    md.replaceYContent(ydocComment, editedBefore);
    expect(md.serializePreserving(md.fromYDoc(ydocComment), withComment)).toBe(editedBefore);

    const innerOpen = [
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
      "",
    ].join("\n");
    expect(save(innerOpen)).toBe(innerOpen);

    // A5: 3,000 nested toggles (~129 KB, below MAX_BODY) open and serialize without stack overflow.
    const deep = `${"<details><summary>A</summary>\n\n".repeat(3000)}X\n\n${"</details>\n\n".repeat(3000)}`;
    const deepDoc = md.fromYDoc(md.toYDoc(deep));
    expect(deepDoc.childCount).toBe(1);
    expect(md.serialize(deepDoc).trim()).toBe(deep.trim());

    // S3: marks and links around atoms survive Yjs round-trip losslessly.
    for (const sample of [
      "==[[A]]==\n",
      "==@(vanr:person:usr_1)==\n",
      "[@(vanr:person:usr_1)](https://example.org)\n",
      "==a $math$ b==\n",
    ]) {
      expect(save(sample)).toBe(sample);
    }

    // S6 + S8: toggle first in list item and Unicode `İ` summary survive Yjs.
    const listToggle = "- <details><summary>A</summary>\n\n  B\n\n  </details>\n";
    expect(save(listToggle)).toBe(listToggle);
    const istanbul = "<details><summary>İstanbul</summary>\n\n- [x] B\n\n</details>\n";
    expect(save(istanbul)).toBe(istanbul);

    // S2/A6 + S4/S7/S11/S12: toYDoc stamps schemaVersion=2, legacy docs read 1 without mutating doc.share,
    // and Round 3 edge cases survive Yjs round-trip losslessly.
    const stamped = md.toYDoc("Hello\n");
    expect(readSchemaVersion(stamped)).toBe(WIKI_EDITOR_SCHEMA_VERSION);
    expect(stamped.share.has(YMETA)).toBe(true);
    const legacy = new Y.Doc();
    expect(readSchemaVersion(legacy)).toBe(1);
    expect(legacy.share.has(YMETA)).toBe(false);

    for (const sample of [
      "x==\\=42==\n",
      "==**<https://example.com>**==\n",
      "> **Review\n> @(vanr:person:usr_1)** today.\n",
      "==**#bug**==\n",
    ]) {
      expect(save(sample)).toBe(sample);
    }
  });
});
