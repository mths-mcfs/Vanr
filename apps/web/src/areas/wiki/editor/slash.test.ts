// The `/` menu in a table: what each item makes of the page's Markdown, and where it leaves the cursor.
import { afterEach, describe, expect, test } from "bun:test";
import { defaultValueCtx, Editor, editorViewCtx, rootCtx, serializerCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { TextSelection } from "@milkdown/kit/prose/state";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { filterSlash, type SlashId, type SlashPlace } from "./slash.ts";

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
