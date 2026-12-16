// The `/` menu in tables and prose: categorization, EN/pt-BR search, Markdown output, and cursor placement.
import { afterEach, describe, expect, test } from "bun:test";
import {
  defaultValueCtx,
  Editor,
  editorViewCtx,
  parserCtx,
  rootCtx,
  serializerCtx,
} from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { TextSelection } from "@milkdown/kit/prose/state";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import en from "../../../messages/wiki/en.ts";
import ptBR from "../../../messages/wiki/pt-BR.ts";
import { filterSlash, SLASH_CATEGORIES, type SlashId, type SlashItem, type SlashPlace } from "./slash.ts";

const PRICES = "| Item | Price |\n| ---- | ----- |\n| Rye  | 12    |\n| Corn | 9     |\n";
const label = (item: { id: string }) => item.id;

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** Picks the item with the cursor after this cell's text: the Markdown then, and the text before the cursor. */
async function pick(id: SlashId, cell: string, markdown = PRICES, place: SlashPlace = "tableBody") {
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, document.createElement("div"));
      ctx.set(defaultValueCtx, markdown);
      configureWikiMarkdown(ctx);
    })
    .use(wikiMarkdownPlugins)
    .create();
  close = () => editor.destroy();
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    let after = -1;
    view.state.doc.descendants((node: Node, at: number) => {
      if (node.isText && node.text === cell) after = at + cell.length;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, after)));
    filterSlash("", label, place)
      .find((item) => item.id === id)
      ?.run(ctx);
    view.state.doc.check();
    const { selection, doc } = view.state;
    return { markdown: ctx.get(serializerCtx)(doc), cursor: selection.$from.parent.textContent, selection };
  });
}

describe("the / menu in a table", () => {
  test("offers what changes the table and none of the blocks a cell can't hold", () => {
    const at = (place: SlashPlace) => filterSlash("", label, place).map((item) => item.id);
    expect(at("tableBody")).toEqual([
      "rowBelow",
      "colRight",
      "alignLeft",
      "alignCenter",
      "alignRight",
      "deleteRow",
      "deleteCol",
    ]);
    expect(at("tableHead")).not.toContain("deleteRow");
    expect(filterSlash("coluna", label, "tableBody").map((item) => item.id)).toEqual([
      "colRight",
      "deleteCol",
    ]);
  });

  test.each([
    [
      "rowBelow",
      "Rye",
      "| Item | Price |\n| ---- | ----- |\n| Rye  | 12    |\n|      |       |\n| Corn | 9     |\n",
    ],
    ["deleteRow", "Rye", "| Item | Price |\n| ---- | ----- |\n| Corn | 9     |\n"],
    ["deleteCol", "Rye", "| Price |\n| ----- |\n| 12    |\n| 9     |\n"],
    [
      "colRight",
      "12",
      "| Item | Price |  |\n| ---- | ----- | - |\n| Rye  | 12    |  |\n| Corn | 9     |  |\n",
    ],
  ] as const)("%s from the cursor's cell", async (id, cell, expected) => {
    const squeeze = (markdown: string) => markdown.replace(/ +/g, " ").replace(/-+/g, "-");
    expect(squeeze((await pick(id, cell)).markdown)).toBe(squeeze(expected));
  });

  test("aligns the whole column, heading and all, and the cursor stays to type on", async () => {
    const { markdown, cursor, selection } = await pick("alignRight", "12");
    expect(markdown).toBe("| Item | Price |\n| ---- | ----: |\n| Rye  |    12 |\n| Corn |     9 |\n");
    expect([cursor, selection.empty]).toEqual(["12", true]);
  });

  test("the only row of a table is emptied, and its only column takes the table with it", async () => {
    const row = await pick("deleteRow", "x", "| a | b |\n| - | - |\n| x | y |\n\nAfter.\n");
    expect(row.markdown).toBe("| a | b |\n| - | - |\n|   |   |\n\nAfter.\n");
    await close?.();
    const column = await pick("deleteCol", "x", "| a |\n| - |\n| x |\n\nAfter.\n");
    expect(column.markdown).toBe("After.\n");
  });
});

describe("the categorized / menu in prose", () => {
  const enLabel = (item: SlashItem) => en[`slash.${item.id}`];
  const enDesc = (item: SlashItem) => en[`slash.desc.${item.id}`];
  const ptLabel = (item: SlashItem) => ptBR[`slash.${item.id}`];
  const ptDesc = (item: SlashItem) => ptBR[`slash.desc.${item.id}`];

  test("groups text commands in category order and matches EN/pt-BR titles, descriptions, and aliases", () => {
    const all = filterSlash("", enLabel, "text", enDesc);
    const categories = all.map((item) => item.category);
    // Categories appear monotonically in SLASH_CATEGORIES order.
    let prevOrder = -1;
    for (const cat of categories) {
      const order = SLASH_CATEGORIES.indexOf(cat);
      expect(order).toBeGreaterThanOrEqual(prevOrder);
      prevOrder = order;
    }
    expect(new Set(categories)).toEqual(new Set(["basic", "lists", "blocks", "media"]));

    // EN and pt-BR aliases & accent-insensitive search.
    const hits = (q: string, usePt = false) =>
      filterSlash(q, usePt ? ptLabel : enLabel, "text", usePt ? ptDesc : enDesc).map((item) => item.id);

    expect(hits("callout")).toEqual(["callout", "calloutTip", "calloutWarning", "calloutNote"]);
    expect(hits("info")).toContain("callout");
    expect(hits("alerta", true)).toContain("calloutWarning");
    expect(hits("dica", true)).toContain("calloutTip");
    expect(hits("nota", true)).toContain("calloutNote");
    expect(hits("acordeao", true)).toEqual(["toggle"]);
    expect(hits("acordeão", true)).toEqual(["toggle"]);
    expect(hits("toggle")).toEqual(["toggle"]);
    expect(hits("codigo", true)).toEqual(["code"]);
    expect(hits("checklist")).toEqual(["task"]);
    expect(hits("tabela", true)).toEqual(["table"]);
    expect(hits("divisor", true)).toEqual(["divider"]);
    expect(hits("mermaid")).toEqual(["diagram"]);
    expect(hits("image")).toEqual(["image"]);
    expect(hits("imagem", true)).toEqual(["image"]);
    expect(hits("attachment")).toEqual(["attachment"]);
    expect(hits("anexo", true)).toEqual(["attachment"]);
    expect(hits("base")).toEqual(["base"]);
    expect(hits("visao", true)).toEqual(["base"]);
    expect(hits("h2")).toEqual(["h2"]);
    // Description search works too.
    expect(hits("collapsible")).toEqual(["toggle"]);
    expect(hits("recolhivel", true)).toEqual(["toggle"]);
  });

  test.each([
    ["callout", "[!info]"],
    ["calloutTip", "[!tip]"],
    ["calloutWarning", "[!warning]"],
    ["calloutNote", "[!note]"],
  ] as const)(
    "inserting /%s creates a callout with %s that round-trips idempotently (md1 === md2)",
    async (id, marker) => {
      const editor = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, document.createElement("div"));
          ctx.set(defaultValueCtx, "Hello world\n");
          configureWikiMarkdown(ctx);
        })
        .use(wikiMarkdownPlugins)
        .create();
      close = () => editor.destroy();

      const result = editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parse = ctx.get(parserCtx);
        const serialize = ctx.get(serializerCtx);
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
        filterSlash("", enLabel, "text")
          .find((item) => item.id === id)
          ?.run(ctx);
        view.state.doc.check();
        const md1 = serialize(view.state.doc);
        const md2 = serialize(parse(md1));
        return { md1, md2 };
      });

      expect(result.md1).toBe(`> ${marker} Hello world\n`);
      expect(result.md1).toBe(result.md2);
    },
  );

  test("inserting /toggle converts a paragraph via blockOps and round-trips idempotently", async () => {
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, "Details title\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const result = editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const parse = ctx.get(parserCtx);
      const serialize = ctx.get(serializerCtx);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "toggle")
        ?.run(ctx);
      view.state.doc.check();
      const parentName = view.state.selection.$from.parent.type.name;
      const md1 = serialize(view.state.doc);
      const md2 = serialize(parse(md1));
      return { parentName, md1, md2 };
    });

    expect(result.parentName).toBe("toggle_summary");
    expect(result.md1).toBe("<details><summary>Details title</summary>\n\n</details>\n");
    expect(result.md1).toBe(result.md2);
  });

  test("inserting /toggle preserves wiki links, mentions, tags, and images (S2/A2)", async () => {
    const source = "[[Plan]] and @(vanr:person:usr_1) #tag ![chart](https://example.com/chart.png)\n";
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, source);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const result = editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const parse = ctx.get(parserCtx);
      const serialize = ctx.get(serializerCtx);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "toggle")
        ?.run(ctx);
      view.state.doc.check();
      const md1 = serialize(view.state.doc);
      const md2 = serialize(parse(md1));
      return { md1, md2 };
    });

    expect(result.md1).toContain("[[Plan]]");
    expect(result.md1).toContain("@(vanr:person:usr_1)");
    expect(result.md1).toContain("#tag");
    expect(result.md1).toContain("![chart](https://example.com/chart.png)");
    expect(result.md1).toBe(result.md2);
  });

  test("inserting /toggle preserves image title, spaced/unbalanced URLs, escaped alt, and quoted/multiline titles when reparsed (S2/A2)", async () => {
    const cases = [
      {
        md: 'See [[Guide]] ![chart](<https://example.com/report Q1.png> "Trend for Q1") $x^2$\n',
        expected: { alt: "chart", src: "https://example.com/report Q1.png", title: "Trend for Q1" },
      },
      {
        md: '![chart](https://example.com/chart.png "Trend for Q1")\n',
        expected: { alt: "chart", src: "https://example.com/chart.png", title: "Trend for Q1" },
      },
      {
        md: '![chart \\[Q1\\]](<https://example.com/report (Q1.png> "Trend \\"Q1\\" (final)")\n',
        expected: {
          alt: "chart [Q1]",
          src: "https://example.com/report (Q1.png",
          title: 'Trend "Q1" (final)',
        },
      },
      {
        md: '![chart](https://example.com/chart.png "Trend for\nQ1")\n',
        expected: { alt: "chart", src: "https://example.com/chart.png", title: "Trend for\nQ1" },
      },
      {
        md: '![chart\nQ1](https://example.com/chart.png "R&D &amp;amp; &amp;#10;\nQ1")\n',
        expected: {
          alt: "chart\nQ1",
          src: "https://example.com/chart.png",
          title: "R&D &amp; &#10;\nQ1",
        },
      },
    ] as const;

    for (const { md, expected } of cases) {
      const editor = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, document.createElement("div"));
          ctx.set(defaultValueCtx, md);
          configureWikiMarkdown(ctx);
        })
        .use(wikiMarkdownPlugins)
        .create();
      close = () => editor.destroy();

      const result = editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parse = ctx.get(parserCtx);
        const serialize = ctx.get(serializerCtx);
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
        filterSlash("", enLabel, "text")
          .find((item) => item.id === "toggle")
          ?.run(ctx);
        view.state.doc.check();
        const toggleChildCount = view.state.doc.firstChild?.childCount ?? 0;
        const summaryText = view.state.doc.firstChild?.firstChild?.textContent ?? "";
        const md1 = serialize(view.state.doc);
        const md2 = serialize(parse(md1));
        const reparsedSummary = parse(`${summaryText}\n`);
        const images: { alt: string; src: string; title: string }[] = [];
        reparsedSummary.descendants((node: Node) => {
          if (node.type.name === "image") {
            images.push({
              alt: String(node.attrs.alt ?? ""),
              src: String(node.attrs.src ?? ""),
              title: String(node.attrs.title ?? ""),
            });
          }
        });
        return { toggleChildCount, summaryText, md1, md2, imageAttrs: images[0] ?? null };
      });

      expect(result.toggleChildCount).toBe(1);
      expect(result.imageAttrs).toEqual(expected);
      expect(result.md1).toBe(result.md2);
      await close();
      close = undefined;
    }
  });

  test("inserting /toggle preserves link multiline and ampersand titles when reparsed (S2/A2)", async () => {
    const cases = [
      {
        md: '[report](https://example.com/report "Trend for\nQ1")\n',
        expected: { text: "report", href: "https://example.com/report", title: "Trend for\nQ1" },
      },
      {
        md: '[report](https://example.com/report "R&D &amp;amp; &amp;#10;\nQ1")\n',
        expected: {
          text: "report",
          href: "https://example.com/report",
          title: "R&D &amp; &#10;\nQ1",
        },
      },
    ] as const;

    for (const { md, expected } of cases) {
      const editor = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, document.createElement("div"));
          ctx.set(defaultValueCtx, md);
          configureWikiMarkdown(ctx);
        })
        .use(wikiMarkdownPlugins)
        .create();
      close = () => editor.destroy();

      const result = editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parse = ctx.get(parserCtx);
        const serialize = ctx.get(serializerCtx);
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
        filterSlash("", enLabel, "text")
          .find((item) => item.id === "toggle")
          ?.run(ctx);
        view.state.doc.check();
        const toggleChildCount = view.state.doc.firstChild?.childCount ?? 0;
        const summaryText = view.state.doc.firstChild?.firstChild?.textContent ?? "";
        const md1 = serialize(view.state.doc);
        const md2 = serialize(parse(md1));
        const reparsedSummary = parse(`${summaryText}\n`);
        const links: { text: string; href: string; title: string }[] = [];
        reparsedSummary.descendants((node: Node) => {
          if (node.isText) {
            const linkMark = node.marks.find((mark) => mark.type.name === "link");
            if (linkMark) {
              links.push({
                text: node.text ?? "",
                href: String(linkMark.attrs.href ?? ""),
                title: String(linkMark.attrs.title ?? ""),
              });
            }
          }
        });
        return { toggleChildCount, md1, md2, linkAttrs: links[0] ?? null };
      });

      expect(result.toggleChildCount).toBe(1);
      expect(result.linkAttrs).toEqual(expected);
      expect(result.md1).toBe(result.md2);
      await close();
      close = undefined;
    }
  });

  test("inserting /toggle inside a multi-item list converts only that item and preserves siblings (S1/A1)", async () => {
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, "- Alpha\n- Beta\n- Gamma\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const result = editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const parse = ctx.get(parserCtx);
      const serialize = ctx.get(serializerCtx);
      let betaEnd = -1;
      view.state.doc.descendants((node: Node, pos: number) => {
        if (node.isText && node.text === "Beta") betaEnd = pos + node.text.length;
      });
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, betaEnd)));
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "toggle")
        ?.run(ctx);
      view.state.doc.check();
      const md1 = serialize(view.state.doc);
      const md2 = serialize(parse(md1));
      return { md1, md2 };
    });

    expect(result.md1).toBe("- Alpha\n\n<details><summary>Beta</summary>\n\n</details>\n\n- Gamma\n");
    expect(result.md1).toBe(result.md2);
  });

  test("inserting /toggle inside an existing toggle_summary never wipes its body (S1/A1)", async () => {
    const original = "<details><summary>Existing</summary>\n\nBody must survive.\n\n</details>\n";
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, original);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const md = editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "toggle")
        ?.run(ctx);
      view.state.doc.check();
      return ctx.get(serializerCtx)(view.state.doc);
    });

    expect(md).toBe(original);
  });

  test("invoking /image and /attachment delegates to pickUpload only when editable", async () => {
    let editable = true;
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, "Hello\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const picked: string[] = [];
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.setProps({ editable: () => editable });
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "image")
        ?.run(ctx, { pickUpload: (kind) => picked.push(kind) });
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "attachment")
        ?.run(ctx, { pickUpload: (kind) => picked.push(kind) });

      editable = false;
      view.setProps({ editable: () => editable });
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "image")
        ?.run(ctx, { pickUpload: (kind) => picked.push(kind) });
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "attachment")
        ?.run(ctx, { pickUpload: (kind) => picked.push(kind) });
    });

    expect(picked).toEqual(["image", "attachment"]);
  });

  test("inserting /base creates a fenced base code block that round-trips idempotently", async () => {
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.createElement("div"));
        ctx.set(defaultValueCtx, "\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();
    close = () => editor.destroy();

    const result = editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const parse = ctx.get(parserCtx);
      const serialize = ctx.get(serializerCtx);
      filterSlash("", enLabel, "text")
        .find((item) => item.id === "base")
        ?.run(ctx);
      view.state.doc.check();
      const md1 = serialize(view.state.doc);
      const md2 = serialize(parse(md1));
      return { md1, md2 };
    });

    expect(result.md1).toBe("```base\n```\n");
    expect(result.md1).toBe(result.md2);
  });
});
