// The editor on a live document shared by two people: what it shows around the text (the changes agents
// proposed, a table's controls, a diagram) never changes the document, and never keeps the other's out.
import { beforeAll, describe, expect, mock, test } from "bun:test";
import { editorViewCtx, Editor as Milkdown, parserCtx, rootCtx, serializerCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { TextSelection } from "@milkdown/kit/prose/state";
import { collab, collabServiceCtx } from "@milkdown/plugin-collab";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { WikiComment, WikiMentionCandidate, WikiMentionRef, WikiResolvedMention } from "@vanr/contract";
import { anchorAt, locate } from "@vanr/engine/wiki/anchor";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { createRef } from "react";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { LocaleProvider } from "../../../i18n/react.tsx";
import { memoryStore } from "../../../platform/storage.ts";
import { anchorFor } from "../page/Annotations.tsx";
import type { Live } from "../page/collab.ts";
import type { TocHeading } from "../page/PageToc.tsx";
import {
  ALL_TURN_INTO_KINDS,
  deleteBlock,
  duplicateBlock,
  moveBlock,
  turnBlockInto,
  validateLinkUrl,
} from "./blockOps.ts";
import { type CommentHighlights, commentHighlightsKey, commentHighlightsPlugin } from "./comments-plugin.ts";
import { Editor, type EditorHandle, type LinkCandidate, type Picked, trimPicked } from "./Editor.tsx";
import type { Proposed } from "./proposals.ts";

const BODY = `# Closing

Cover the oven. Then leave.

- Count the till
- Feed the cat

| Task | Who   |
| ---- | ----- |
| Till | Jonas |

The end.
`;

let parse: (markdown: string) => Node;
let serialize: (doc: Node) => string;
beforeAll(async () => {
  const editor = await Milkdown.make().config(configureWikiMarkdown).use(wikiMarkdownPlugins).create();
  parse = editor.action((ctx) => ctx.get(parserCtx));
  serialize = editor.action((ctx) => ctx.get(serializerCtx));
});

const textOf = (doc: Y.Doc) => doc.getXmlFragment("prosemirror");
const markdownOf = (doc: Y.Doc) =>
  serialize(yXmlFragmentToProseMirrorRootNode(textOf(doc), parse("").type.schema));

/** A page's live document with this text, and the same one on another person's machine. */
function shared(body: string): { mine: Y.Doc; theirs: Y.Doc } {
  const mine = new Y.Doc();
  prosemirrorToYXmlFragment(parse(body), textOf(mine));
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  for (const [from, to] of [
    [mine, theirs],
    [theirs, mine],
  ] as const)
    from.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "wire") Y.applyUpdate(to, update, "wire");
    });
  return { mine, theirs };
}

const hooks = {
  resolve: () => ({ kind: "missing" as const }),
  open: () => {},
  create: () => {},
  openFile: () => {},
  imageUrl: async () => "",
  href: () => "#",
};
const none = (body = BODY): Proposed => ({ body, changes: [] });
const asks = (...changes: [oldStr: string, newStr: string][]) => asksOn(BODY, ...changes);
const asksOn = (body: string, ...changes: [oldStr: string, newStr: string][]): Proposed => ({
  body,
  changes: changes.map(([oldStr, newStr], n) => ({ key: `p/${n}`, oldStr, newStr })),
});

/** One person's editor, with the changes proposed to the page. */
async function open(doc: Y.Doc, proposed: Proposed) {
  const source = { kind: "live" as const, live: { doc, provider: { awareness: null } } as unknown as Live };
  const screenOf = (now: Proposed) => (
    <LocaleProvider initial="en" store={memoryStore()}>
      <Editor
        source={source}
        editable
        label="Text"
        pages={[]}
        hooks={hooks}
        proposed={now}
        renderChange={(key, edited) => <p data-edited={edited}>change {key}</p>}
      />
    </LocaleProvider>
  );
  const view = await act(async () => render(screenOf(proposed)));
  const text = await within(view.container).findByRole("textbox", { name: "Text" });
  await waitFor(() => expect(text.textContent).toContain("The end."));
  return {
    text,
    show: (now: Proposed) => act(async () => view.rerender(screenOf(now))),
    /** The text right before a change's frame. */
    before: (key: string) =>
      within(text).getByText(`change ${key}`).parentElement?.previousElementSibling?.textContent,
    struck: () => [...text.querySelectorAll(".wiki-proposed__old")].map((each) => each.textContent),
    /** The blocks with the rail of a passage being replaced. */
    railed: () => [...text.querySelectorAll(".wiki-proposed__passage")].map((each) => each.textContent),
    /** The changes by a text that is no longer the published one. */
    edited: () => [...text.querySelectorAll("[data-edited=true]")].map((each) => each.textContent),
    shown: () =>
      within(text)
        .queryAllByText(/^change /)
        .map((each) => each.textContent),
  };
}

/** The person with this document types at the start of one of its blocks, or over all of its text. */
function typeAtBlock(doc: Y.Doc, index: number, typed: string, over = false) {
  const block = textOf(doc).get(index);
  const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error(`block ${index} holds no text`);
  if (over) text.delete(0, text.length);
  text.insert(0, typed);
}

describe("proposed changes in the live text", () => {
  test("another person's edits arrive while a proposal is in view, also in its passage, and stay after it goes", async () => {
    const { mine, theirs } = shared(BODY);
    const editor = await open(mine, asks(["Cover the oven.", "Cover the oven twice."]));
    const peer = await open(theirs, none());
    expect(editor.shown()).toEqual(["change p/0"]);

    await act(async () => typeAtBlock(theirs, 1, "First, "));
    await act(async () => typeAtBlock(theirs, 4, "Really. "));
    for (const { text } of [editor, peer]) {
      expect(text.textContent).toContain("First, Cover the oven. Then leave.");
      expect(text.textContent).toContain("Really. The end.");
    }
    // Its passage is no longer there: the change is by the page alone.
    expect(editor.shown()).toEqual([]);

    await editor.show(none());
    expect(editor.shown()).toEqual([]);
    const expected = BODY.replace("Cover", "First, Cover").replace("The end", "Really. The end");
    expect(markdownOf(mine)).toBe(expected);
    expect(markdownOf(theirs)).toBe(expected);
  });

  test("opening and closing proposals, tables and diagrams writes nothing to the document", async () => {
    const body = `${BODY}\n\`\`\`mermaid\ngraph LR; A-->B\n\`\`\`\n`;
    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (update: Uint8Array) => written.push(update));
    const editor = await open(mine, { ...asks(["The end.", ""]), body });
    expect(editor.shown()).toHaveLength(1);
    await editor.show(none(body));
    expect(written).toEqual([]);
    expect(markdownOf(mine)).toBe(body);
  });

  test("each change stands by its passage: a paragraph, an item of a list, a whole table, a new block", async () => {
    const editor = await open(
      shared(BODY).mine,
      asks(
        ["Cover the oven.", "Cover the stove."],
        ["- Count the till", "- Count the till twice"],
        ["| Till | Jonas |", "| Till | Ana |"],
        ["The end.", "The end.\n\nGood night."],
      ),
    );
    expect(editor.shown()).toHaveLength(4);
    expect(editor.before("p/0")).toBe("Cover the oven. Then leave.");
    expect(editor.before("p/1")).toBe("Count the till");
    expect(editor.before("p/2")).toContain("TillJonas");
    expect(editor.before("p/3")).toBe("The end.");
  });

  test("among equal paragraphs, the one the change names is marked, with the change right after it", async () => {
    const body = "Prepare.\n\nWash.\n\nWash.\n\nPack.\n\nThe end.\n";
    const takesOut = async (oldStr: string, newStr: string, page = body) => {
      const { text, struck, railed } = await open(shared(page).mine, asksOn(page, [oldStr, newStr]));
      const blocks = [...text.children];
      const marked = blocks.flatMap((each, at) =>
        each.outerHTML.includes("wiki-proposed__old") ? [at] : [],
      );
      const card = blocks.findIndex((each) => each.textContent === "change p/0");
      return { struck: struck(), railed: railed(), marked, card };
    };
    const first = { struck: ["Wash."], railed: ["Wash."], marked: [1], card: 2 };
    expect(await takesOut("Prepare.\n\nWash.", "Prepare.")).toEqual(first);
    expect(await takesOut("Wash.\n\nPack.", "Pack.")).toEqual({ ...first, marked: [2], card: 3 });
    // What has no letters, or is one thing to the editor, is told apart as well.
    for (const same of ["[[Checklist]]", "…", "![](vanr:a)", "#tag", "***"]) {
      const page = body.replaceAll("Wash.", same);
      // A divider has no text to strike: its rail and the card say which one.
      const struck = same !== "***";
      const one = await takesOut(`Prepare.\n\n${same}`, "Prepare.", page);
      expect([same, one.marked, one.railed.length, one.card]).toEqual([same, struck ? [1] : [], 1, 2]);
      const two = await takesOut(`${same}\n\nPack.`, "Pack.", page);
      expect([same, two.marked, two.railed.length, two.card]).toEqual([same, struck ? [2] : [], 1, 3]);
    }
    // The next paragraph starts with the same letters, and a page has snippets of the wiki's own.
    const alike = "> [!note] #tag Wash.\n\nWash.\n\nWater.\n\n[[Wash]] ^end\n\nThe end.\n";
    expect(await takesOut("Wash.\n\nWater.", "Water.", alike)).toEqual(first);
    // A new paragraph like the one after it goes before that one.
    expect(await takesOut("Prepare.", "Prepare.\n\nWash.")).toMatchObject({ railed: [], card: 1 });
    // A change of the Markdown alone, which reads the same, is also where it would be.
    const apart = await takesOut("Prepare.\n\nWash.", "Prepare.\n\n\nWash.");
    expect(apart).toEqual({ struck: [], railed: [], marked: [], card: 1 });
    // Two lists become one when what is between them goes: only that is marked.
    const lists = "- Wash.\n\nThen.\n\n- Dry.\n\nThe end.\n";
    expect(await takesOut("Then.", "", lists)).toEqual({ ...first, struck: ["Then."], railed: ["Then."] });
  });

  test("among equal words of one block, the one the change names is marked", async () => {
    const struck = async (page: string, oldStr: string, newStr: string, edited = false) => {
      const { mine, theirs } = shared(`${page}\n\nThe end.\n`);
      const { text } = await open(mine, asksOn(`${page}\n\nThe end.\n`, [oldStr, newStr]));
      if (edited) await act(async () => typeAtBlock(theirs, 1, "Really. "));
      const marks = [...text.querySelectorAll(".wiki-proposed__old")];
      for (const each of marks) each.replaceWith(`<${each.textContent}>`);
      const clone = text.firstElementChild?.cloneNode(true) as Element | undefined;
      if (clone !== undefined) {
        for (const bar of clone.querySelectorAll(".wiki-code__bar")) bar.remove();
      }
      return clone?.textContent?.replace("change p/0", "");
    };
    expect(await struck("Go … … on.", "Go …", "Go")).toBe("Go< …> … on.");
    expect(await struck("- Dry.\n- Wash.\n- Wash.\n- Pack.", "Dry.\n- Wash.", "Dry.")).toBe(
      "Dry.<Wash.>Wash.Pack.",
    );
    expect(await struck("> - Wash.\n> - Wash.\n> - Pack.", "Wash.\n> - Pack.", "Scrub.\n> - Pack.")).toBe(
      "Wash.<Wash>.Pack.",
    );
    expect(await struck("- Dry.\n- Wash.\n- Wash.\n- Pack.", "Wash.\n- Pack.", "Pack.")).toBe(
      "Dry.Wash.<Wash.>Pack.",
    );
    expect(await struck("[[Wash]] or [[Wash]] it.", "[[Wash]] or", "Dry or")).toBe("<Wash> or Wash it.");
    expect(await struck("[[Wash]] or [[Wash]] it.", "or [[Wash]]", "or")).toBe("Wash or< ><Wash> it.");
    expect(await struck("a\\_b &amp; 1\\. go go", "&amp; 1\\. go", "&amp; 1\\. run")).toBe(
      "a_b & 1. <go> go",
    );
    // A tag, a link and a line break split the text around them, which is read past its entities and escapes.
    const dry = ["dry. Wash.", "dry. Mop."] as const;
    for (const [page, shown] of [
      ["Rinse &amp; dry. Wash. Wash. #tag", "Rinse & dry. <Wash>. Wash. #tag"],
      ["#tag Rinse \\& dry. Wash. Wash. #tag", "#tag Rinse & dry. <Wash>. Wash. #tag"],
      ["[[Sink]] &amp;amp; &nope; dry. Wash. Wash.", "Sink &amp; &nope; dry. <Wash>. Wash."],
      ["Rinse &#x1F600; #tag dry. Wash. Wash.", "Rinse 😀 #tag dry. <Wash>. Wash."],
      ["> Rinse &lt;\n> \\> dry. Wash. Wash. #tag", "Rinse < > dry. <Wash>. Wash. #tag"],
      ["# \\*Rinse &ngE; dry. Wash. Wash. #tag", "*Rinse ≧̸ dry. <Wash>. Wash. #tag"],
    ] as const)
      expect(await struck(page, ...dry)).toBe(shown);
    expect(await struck("Rinse &#x1F600; then Wash. Wash.", "then Wash.", "then Mop.")).toBe(
      "Rinse 😀 then <Wash>. Wash.",
    );
    expect(await struck("Go &amp; go &amp; go.", "Go &amp;", "Go &lt;")).toBe("Go <&> go & go.");
    expect(await struck("Go &nope; now.", "&nope;", "&nXpe;")).toBe("Go &n<o>pe; now.");
    // The language of a code block is not its code, also when it says the same.
    expect(await struck("```banana\nana\n```", "\nana", "\naxa")).toBe("a<n>a");
    expect(await struck("```go now\ngo now\n```", "\ngo now", "\ngo on")).toBe("go <now>");
    // What a quote or an item puts before each line of a code is not in it.
    const quoted = "> ```banana\n> ana\n>\n> tail\n> ```";
    for (const edited of [false, true])
      for (const [page, oldStr, newStr, shown] of [
        [quoted, "\n> ana", "\n> axa", "a<n>a\n\ntail"],
        [quoted, "> tail", "> tall", "ana\n\nta<i>l"],
        [quoted, ">\n> tail", "> tail", "ana\n<\n>tail"],
        [quoted, "ana\n>\n> tail", "tail", "<ana\n\n>tail"],
        ["> > ~~~\n> >  ana\n> > tail\n> > ~~~", "\n> > tail", "\n> > tall", " ana\nta<i>l"],
        ["- ```ana\n  ana\n    tail\n  ```", "\n  ana", "\n  axa", "a<n>a\n  tail"],
        [">     ana\n>     tail", "tail", "tall", "ana\nta<i>l"],
        // Nor in a code among words, which may go on in the next line.
        ["Run `go on\nana now` and ana.", "\nana", "\naxa", "Run go on\na<n>a now and ana."],
        ["> Run `go on\n> ana now` and ana.", "\n> ana", "\n> axa", "Run go on\na<n>a now and ana."],
        // CRLF inside blockquote-nested fenced code blocks strikes only the changed character.
        ["> ```\r\n> ana\r\n> tail\r\n> ```", "> ana", "> axa", "a<n>a\r\ntail"],
        ["> ```\r\n> ana\r\n> tail\r\n> ```", "> tail", "> tall", "ana\r\nta<i>l"],
        ["> ```banana\r\n> ana\r\n>\r\n> tail\r\n> ```", "> tail", "> tall", "ana\r\n\r\nta<i>l"],
        // Double-backtick inline code skips its opening delimiter and optional padding space.
        ["> ``\n> `\n> ``", "\n> `\n", "\n> x\n", "<`>"],
        ["> ``\r\n> `\r\n> ``", "\r\n> `\r\n", "\r\n> x\r\n", "<`>"],
        ["> `` `\n> x ``", "`` `", "`` y", "<`>\nx"],
        ["`` ` ``", " ` ", " x ", "<`>"],
        ["``  a  ``", "  a", "  b", " <a> "],
      ] as const)
        expect([page, await struck(page, oldStr, newStr, edited)]).toEqual([page, shown]);
  });

  test("a character is struck whole, also one written in many parts", async () => {
    for (const [was, now] of [
      ["🍏", "🍎"],
      // The same first half and the same last one, so nothing would be left to strike.
      ["😀", "🙀🈀"],
      ["🇧🇷", "🇧🇪"],
      ["👍🏽", "👍🏿"],
      ["&#x1F34F;", "&#x1F34E;"],
    ] as const) {
      const page = `Pack ${was} and go.\n\nThe end.\n`;
      const { struck } = await open(shared(page).mine, asksOn(page, [was, now]));
      expect(struck()).toEqual([was.startsWith("&") ? "🍏" : was]);
    }
  });

  test("a passage another person rewrites has no marks nor card, until it says what was published again", async () => {
    const { mine, theirs } = shared(BODY);
    const editor = await open(
      mine,
      asks(["The end.", "The very end."], ["Cover the oven.", "Cover the stove."]),
    );
    expect([editor.edited(), editor.railed()]).toEqual([[], ["Cover the oven. Then leave.", "The end."]]);

    await act(async () => typeAtBlock(theirs, 4, "Water the flowers.", true));
    expect([editor.shown(), editor.railed()]).toEqual([["change p/1"], ["Cover the oven. Then leave."]]);
    expect(editor.struck()).toEqual(["oven"]);
    expect(markdownOf(mine)).toBe(BODY.replace("The end.", "Water the flowers."));

    await act(async () => typeAtBlock(theirs, 4, "The end.", true));
    expect(editor.before("p/0")).toBe("The end.");
    expect([editor.edited(), editor.railed()]).toEqual([[], ["Cover the oven. Then leave.", "The end."]]);
  });

  test("a block put inside a passage, or a twin of it put or taken by it, is a passage that changed", async () => {
    const page = "Prepare.\n\nWash.\n\nPack.\n\nThe end.\n";
    const twins = page.replace("Wash.", "Wash.\n\nWash.");
    const put = (doc: Y.Doc, index: number, typed: string) => {
      const added = new Y.XmlElement("paragraph");
      added.insert(0, [new Y.XmlText(typed)]);
      textOf(doc).insert(index, [added]);
    };
    for (const [body, oldStr, newStr, change, edited] of [
      [page, "Wash.\n\nPack.", "Go.", (doc: Y.Doc) => put(doc, 2, "Note."), true],
      [page, "Wash.", "Scrub.", (doc: Y.Doc) => put(doc, 1, "Wash."), true],
      [page, "Wash.", "Scrub.", (doc: Y.Doc) => put(doc, 2, "Wash."), true],
      [twins, "Prepare.\n\nWash.", "Prepare.", (doc: Y.Doc) => textOf(doc).delete(1, 1), true],
      // Also away from the passage a twin may be what it is now; another block says nothing of it.
      [page, "Wash.", "Scrub.", (doc: Y.Doc) => put(doc, 3, "Wash."), true],
      [page, "Wash.", "Scrub.", (doc: Y.Doc) => put(doc, 0, "Note."), false],
    ] as const) {
      const { mine, theirs } = shared(body);
      const editor = await open(mine, asksOn(body, [oldStr, newStr]));
      expect(editor.edited()).toEqual([]);
      await act(async () => change(theirs));
      expect([editor.shown(), editor.edited()]).toEqual([["change p/0"], edited ? ["change p/0"] : []]);
      // Which of two twins it is can't be told, so neither is struck.
      if (oldStr !== "Wash.\n\nPack.") expect(editor.struck()).toEqual(edited ? [] : ["Wash"]);
    }
  });

  test("what others do to the page, step by step, never strikes a twin of the passage nor takes the card from what is left of it", async () => {
    const page = (...blocks: string[]) => `${blocks.join("\n\n")}\n`;
    const one = page("Prepare.", "Wash.", "Pack.", "The end.");
    const two = page("Prepare.", "Wash.", "Wash.", "Pack.", "The end.");
    const three = page("Prepare.", "Wash.", "Wash.", "Wash.", "Pack.", "The end.");
    const long = page("Prepare.", "Wash.", "Pack.", "Inventory.", "Milk.", "Wash.", "Stop.", "The end.");
    type Step = [does: "put" | "cut" | "write", index: number, text?: string];
    const take = (doc: Y.Doc, [does, index, text = ""]: Step) => {
      if (does === "write") return typeAtBlock(doc, index, text, true);
      if (does === "cut") return textOf(doc).delete(index, 1);
      const added = new Y.XmlElement("paragraph");
      added.insert(0, [new Y.XmlText(text)]);
      textOf(doc).insert(index, [added]);
    };
    const second = ["Wash.\n\nPack.", "Pack."] as const;
    // After the steps of a line: the blocks, with the struck one in <> and the card as | (said to be on other text: !).
    for (const [body, [oldStr, newStr], ...steps] of [
      [
        one,
        ["Wash.", "Scrub."],
        [["put", 1, "Wash."], "Prepare. Wash. ! Wash. Pack. The end."],
        [["write", 3, "Pack. Updated."], "Prepare. Wash. ! Wash. Pack. Updated. The end."],
        [["write", 0, "Ready."], "Ready. Wash. ! Wash. Pack. Updated. The end."],
        [["cut", 1], "Ready. <Wash>. | Pack. Updated. The end."],
      ],
      // Two blocks are copied before themselves, and then only one of the copied ones has no equal.
      [
        one,
        ["Wash.", "Scrub."],
        [["put", 1, "Pack."], ["put", 1, "Wash."], "Prepare. Wash. ! Pack. Wash. Pack. The end."],
        [["write", 4, "Pack. Updated."], "Prepare. Wash. ! Pack. Wash. Pack. Updated. The end."],
        [["write", 4, "Pack."], "Prepare. Wash. ! Pack. Wash. Pack. The end."],
      ],
      // A section longer than the passage, with a twin in it, is moved to before it.
      [
        long,
        ["Prepare.\n\nWash.", "Prepare."],
        [["cut", 2], ["cut", 2], ["cut", 2], ["cut", 2], "Prepare. Wash. ! Stop. The end."],
        [
          ["put", 0, "Wash."],
          ["put", 0, "Milk."],
          ["put", 0, "Inventory."],
          ["put", 0, "Pack."],
          "Pack. Inventory. Milk. Wash. Prepare. Wash. ! Stop. The end.",
        ],
        // Both twins are there and nothing tells which is its own: the card is by one, and none is struck.
        [["cut", 4], "Pack. Inventory. Milk. Wash. ! Wash. Stop. The end."],
      ],
      // It is taken out, and the twin left stands by others.
      [
        long,
        ["Prepare.\n\nWash.", "Prepare."],
        [["cut", 0], ["cut", 0], "Pack. Inventory. Milk. Wash. Stop. The end."],
      ],
      [
        long,
        ["Prepare.\n\nWash.", "Prepare."],
        [
          ["write", 0, "Ready."],
          ["write", 5, "Dry."],
          "Ready. Wash. ! Pack. Inventory. Milk. Dry. Stop. The end.",
        ],
        [["write", 1, "Rinse."], "Ready. Rinse. Pack. Inventory. Milk. Dry. Stop. The end."],
      ],
      // As many twins as there were: the passage's is still there, whatever is around it.
      [
        long,
        ["Prepare.\n\nWash.", "Prepare."],
        [["cut", 0], ["write", 1, "Go."], "Wash. ! Go. Inventory. Milk. Wash. Stop. The end."],
      ],
      // New text before a passage goes before it, also where it was moved to.
      [
        one,
        ["Pack.", "Note.\n\nPack."],
        [["put", 0, "First."], "First. Prepare. Wash. | Pack. The end."],
        [["cut", 3], ["put", 0, "Pack."], "| Pack. First. Prepare. Wash. The end."],
        [["put", 1, "Pack."], "Pack. ! Pack. First. Prepare. Wash. The end."],
      ],
      [
        two,
        second,
        [["cut", 1], "Prepare. Wash. ! Pack. The end."],
        [["write", 2, "Pack it."], "Prepare. Wash. ! Pack it. The end."],
      ],
      // What is put between the two blocks of a passage is in it.
      [two, ["Wash.\n\nPack.", "Go."], [["put", 3, "Note."], "Prepare. Wash. Wash. Note. Pack. ! The end."]],
      [
        two,
        ["Prepare.\n\nWash.", "Prepare.\n\nScrub."],
        [["write", 3, "Pack it."], "Prepare. Wash. ! Wash. Pack it. The end."],
        [["write", 0, "Ready."], "Ready. Wash. ! Wash. Pack it. The end."],
      ],
      // Once the twins are gone the rest of the passage has the card, and it goes with the last of it.
      [
        three,
        ["Prepare.\n\nWash.\n\nWash.", "Prepare.\n\nWash.\n\nScrub."],
        [["cut", 1], "Prepare. Wash. Wash. ! Pack. The end."],
        [["cut", 1], "Prepare. Wash. ! Pack. The end."],
        [["cut", 1], "Prepare. ! Pack. The end."],
        [["cut", 0], "Pack. The end."],
      ],
      // A passage written over has no card, whatever comes by it, until it says the same again.
      [
        one,
        ["Wash.", "Scrub."],
        [["write", 1, "Wash. Use cold water."], "Prepare. Wash. Use cold water. Pack. The end."],
        [["put", 1, "Note."], "Prepare. Note. Wash. Use cold water. Pack. The end."],
        [
          ["cut", 1],
          ["write", 0, "Pack."],
          ["write", 2, "Prepare."],
          "Pack. Wash. Use cold water. Prepare. The end.",
        ],
        [["write", 1, "Wash."], "Pack. <Wash>. | Prepare. The end."],
      ],
      // Not by new text either when only a part of it is.
      [
        one,
        ["Wash.\n\nPack.", "Go."],
        [["write", 2, "Pack it."], ["put", 2, "Note."], "Prepare. Wash. ! Note. Pack it. The end."],
        [["write", 1, "Rinse."], "Prepare. Rinse. Note. Pack it. The end."],
      ],
      // A passage whose blocks changed places has its card after all of them.
      [
        one,
        ["Wash.\n\nPack.", "Go."],
        [["cut", 1], "Prepare. Pack. ! The end."],
        [["put", 2, "Wash."], "Prepare. Pack. Wash. ! The end."],
      ],
      // Part of the passage is still there.
      [one, ["Wash.\n\nPack.", "Go."], [["cut", 2], "Prepare. Wash. ! The end."]],
    ] as [string, readonly [string, string], ...[...Step[], string][]][]) {
      const { mine, theirs } = shared(body);
      const { text } = await open(mine, asksOn(body, [oldStr, newStr]));
      for (const line of steps) {
        const seen = line.at(-1);
        for (const step of line.slice(0, -1) as Step[]) await act(async () => take(theirs, step));
        const blocks = [...text.children].map((each) => {
          if (each.textContent === "change p/0") return each.querySelector("[data-edited=true]") ? "!" : "|";
          const old = each.querySelector(".wiki-proposed__old")?.textContent;
          return old ? each.textContent?.replace(old, `<${old}>`) : each.textContent;
        });
        expect<unknown>(blocks.join(" ")).toBe(seen);
      }
    }
  });

  test("on a very long page, a repeated passage is not struck and keeps its card, and one with no equal is struck", async () => {
    const lines = Array.from({ length: 1_100 }, (_, n) => (n === 500 || n === 501 ? "Wash." : `Line ${n}.`));
    const body = `${lines.join("\n\n")}\n\nThe end.\n`;
    const { mine, theirs } = shared(body);
    const editor = await open(
      mine,
      asksOn(body, ["Wash.\n\nLine 502.", "Line 502."], ["Line 700.", "Line seven hundred."]),
    );
    expect([editor.struck(), editor.edited()]).toEqual([["Wash.", "700"], []]);
    await act(async () => typeAtBlock(theirs, 0, "First. "));
    await act(async () => typeAtBlock(theirs, 1_100, "Really. "));
    expect([editor.struck(), editor.edited()]).toEqual([["700"], ["change p/0"]]);
    expect(editor.before("p/0")).toBe("Wash.");
  }, 20_000);

  test("a passage of many equal blocks keeps its card by the one with no equal that is left of it", async () => {
    const body = `Prepare.\n\n${"Wash.\n\n".repeat(700)}Pack.\n\nStop.\n\nThe end.\n`;
    const { mine, theirs } = shared(body);
    const editor = await open(mine, asksOn(body, [body.slice(10, body.indexOf("\n\nStop.")), "Go."]));
    await act(async () => {
      typeAtBlock(theirs, 0, "Ready. ");
      typeAtBlock(theirs, 702, "Now. ");
      textOf(theirs).delete(1, 1);
    });
    expect([editor.before("p/0"), editor.edited(), editor.struck()]).toEqual(["Pack.", ["change p/0"], []]);
  }, 20_000);

  test("a change the server would not apply, its passage gone or repeated, has no place in the text", async () => {
    const editor = await open(shared(BODY).mine, asks(["Not here.", "Here."], ["the", "a"]));
    expect(editor.shown()).toEqual([]);
  });

  test("a change follows its block when others come and go, and leaves with it", async () => {
    const { mine, theirs } = shared(BODY);
    const editor = await open(mine, asks(["The end.", "The very end."]));
    const added = new Y.XmlElement("paragraph");
    added.insert(0, [new Y.XmlText("New first line.")]);
    await act(async () => textOf(theirs).insert(0, [added]));
    expect(editor.text.textContent).toContain("New first line.");
    expect(editor.before("p/0")).toBe("The end.");
    await act(async () => textOf(theirs).delete(5, 1));
    expect(editor.shown()).toEqual([]);
  });

  test("a proposal with any Markdown keeps the editor working, and shows nothing of it", async () => {
    const odd = [
      "[^1]: note",
      "[^1]",
      "<img src=x onerror=alert(1)>",
      "![x](https://attacker.example/p)",
      "| a |\n| - |",
      "```",
      "[x]: http://a",
      "![a][b]",
      "~~~mermaid\ngraph",
      "***",
      "- [ ] ",
      "1.",
      "&#0;",
      "<br>\n\n<br>",
      "$$\nx",
      "%%",
      "[[",
      "> > >",
      "|",
      "***a** b*",
      "a\\\nb",
      "<!-- x",
      "\t\tcode",
      "- a\n\n      b",
      "[](<>)",
    ];
    const editor = await open(
      shared(BODY).mine,
      asks(...odd.map((text): [string, string] => ["The end.", text]), ["The end.", ""]),
    );
    expect(editor.shown()).toHaveLength(odd.length + 1);
    expect(editor.text.querySelector("img") === null).toBe(true);
  });
});

describe("a table", () => {
  test("its controls say what they do, and its Markdown comes out as it was", async () => {
    const aligned = "| A  |  B | C |\n| :- | -: | - |\n| 1  |  2 | 3 |\n\nThe end.\n";
    const { mine } = shared(aligned);
    const { text } = await open(mine, none(aligned));
    for (const name of [
      "Add a row here",
      "Add a column here",
      "Delete the row",
      "Delete the column",
      "Align the column left",
      "Center the column",
      "Align the column right",
    ])
      expect(within(text).getByRole("button", { name, hidden: true })).toBeDefined();
    expect(markdownOf(mine)).toBe(aligned);
  });

  test("stays the same one on screen when a change is proposed in it and when that goes", async () => {
    const { text, show, shown } = await open(shared(BODY).mine, none());
    const table = () => text.querySelector(".milkdown-table-block");
    const first = table();
    expect(first === null).toBe(false);
    await show(asks(["| Till | Jonas |", "| Till | Ana |"]));
    expect(shown()).toHaveLength(1);
    expect(text.querySelector("td .wiki-proposed__old")?.textContent).toBe("Jonas");
    expect(table() === first).toBe(true);
    await show(none());
    expect(text.querySelector(".wiki-proposed__old") === null).toBe(true);
    expect(table() === first).toBe(true);
  });

  test("its buttons also answer a press with no pointer, by the keyboard or a screen reader", async () => {
    const { mine } = shared(BODY);
    const { text } = await open(mine, none());
    await act(async () => text.querySelector<HTMLElement>('[data-role="col-drag-handle"]')?.click());
    await act(async () => within(text).getByRole("button", { name: "Align the column right" }).click());
    expect(markdownOf(mine)).toContain("| ---: | ----- |");
  });
});

describe("schema v2 blocks and marks in the live editor (toggle, highlight, wiki_mention)", () => {
  test("opening a page with toggle, checklist, bold highlight, mention, table and callout emits zero Yjs updates", async () => {
    const rich = [
      "Intro ==**bold** highlight== and @(vanr:person:usr_1) and [link](https://example.com).",
      "",
      "<details><summary>Release checklist</summary>",
      "",
      "- [x] Verify ==important step== with @(vanr:agent:agt_1)",
      "- [ ] Update [[Guide]]",
      "",
      "</details>",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "> [!note] Callout",
      "> Body text.",
      "",
      "The end.",
      "",
    ].join("\n");
    const { mine } = shared(rich);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const editor = await open(mine, none(rich));

    expect(written).toEqual([]);
    expect(editor.text.querySelector("details.wiki-toggle")).not.toBeNull();
    expect(editor.text.querySelector("summary.wiki-toggle__summary")?.textContent).toBe("Release checklist");
    expect(editor.text.querySelector("mark.wiki-highlight")?.textContent).toBe("bold highlight");
    expect(editor.text.querySelector('[data-mention-kind="person"][data-mention-id="usr_1"]')).not.toBeNull();
    expect(markdownOf(mine)).toBe(
      rich.replace("| --- | --- |\n| 1 | 2 |", "| ----- | ----- |\n| 1     | 2     |"),
    );
  });

  test("proposals before, inside summary, inside body, and after a toggle align accurately (F10)", async () => {
    const docBody = [
      "Before toggle.",
      "",
      "<details><summary>Summary title</summary>",
      "",
      "- [x] First task",
      "- [ ] Second task",
      "",
      "Inside paragraph.",
      "",
      "</details>",
      "",
      "The end.",
      "",
    ].join("\n");

    const editor = await open(
      shared(docBody).mine,
      asksOn(
        docBody,
        ["Before toggle.", "Before toggle updated."],
        ["<summary>Summary title</summary>", "<summary>Updated title</summary>"],
        ["- [x] First task", "- [x] First task done"],
        ["Inside paragraph.", "Inside paragraph edited."],
        ["The end.", "Final line."],
      ),
    );

    expect(editor.shown()).toEqual(["change p/0", "change p/1", "change p/2", "change p/3", "change p/4"]);
    expect(editor.before("p/0")).toBe("Before toggle.");
    expect(editor.before("p/1")).toBe("Summary title");
    expect(editor.before("p/2")).toBe("First task");
    expect(editor.before("p/3")).toBe("Inside paragraph.");
    expect(editor.before("p/4")).toBe("The end.");
    expect(editor.struck()).toEqual(["Summary", "The end"]);
  });

  test("text inside ==highlight== is selectable for commenting (F11)", async () => {
    const body = "Read ==important clause== carefully.\n";
    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            source={{ kind: "static", body }}
            editable={false}
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(body)}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const text = await within(view.container).findByRole("textbox", { name: "Text" });
    await waitFor(() =>
      expect(text.querySelector("mark.wiki-highlight")?.textContent).toBe("important clause"),
    );
    // Verify text inside highlight is selectable ProseMirror text and anchors cleanly in the published Markdown.
    const parsed = parse(body);
    const from = 6;
    const to = 15;
    const picked = trimPicked(
      parsed.textBetween(from, to, "\n\n"),
      parsed.textBetween(0, from, "\n\n"),
      parsed.textBetween(to, parsed.content.size, "\n\n"),
    );
    expect(picked).toEqual({ quote: "important", before: "Read ", after: " clause carefully." });
    const anchor = anchorFor(body, picked as NonNullable<typeof picked>);
    expect(anchor.quote).toBe("important");
    expect(anchor.position).toBe(body.indexOf("important"));
  });

  test("proposals inside toggle summary with Markdown escapes or HTML entities strike only the changed word (S9)", async () => {
    for (const summaryRaw of ["test \\* Summary", "Hello &quot; Summary", "A &amp; Summary"]) {
      const docBody = `<details><summary>${summaryRaw}</summary>\n\nBody.\n\n</details>\n\nThe end.\n`;
      const editor = await open(
        shared(docBody).mine,
        asksOn(docBody, [
          `<summary>${summaryRaw}</summary>`,
          `<summary>${summaryRaw.replace("Summary", "XXX")}</summary>`,
        ]),
      );
      expect(editor.shown()).toEqual(["change p/0"]);
      expect(editor.struck()).toEqual(["Summary"]);
    }
  });

  test("proposals align across highlight+mention atoms inside a toggle with zero Yjs updates (S3/S2)", async () => {
    const docBody = [
      "Before ==hello world==.",
      "",
      "<details><summary>Summary title</summary>",
      "",
      "Body ==@(vanr:person:usr_1)== here.",
      "",
      "</details>",
      "",
      "The end.",
      "",
    ].join("\n");
    const { mine } = shared(docBody);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const editor = await open(
      mine,
      asksOn(
        docBody,
        ["Before ==hello world==.", "Before ==hello updated==."],
        ["<summary>Summary title</summary>", "<summary>Summary updated</summary>"],
        ["Body ==@(vanr:person:usr_1)== here.", "Body ==@(vanr:person:usr_1)== revised."],
        ["The end.", "Final line."],
      ),
    );
    expect(written).toEqual([]);
    expect(editor.shown()).toEqual(["change p/0", "change p/1", "change p/2", "change p/3"]);
    expect(editor.edited()).toEqual([]);
    expect(editor.text.querySelector("mark.wiki-highlight")?.textContent).toBe("hello world");
  });

  test("applying strong across an inline wiki_mention keeps both synced tabs identical without diverging marks (S3)", async () => {
    const body = "Ping @(vanr:person:usr_1) and [[Guide]] now.\n\nThe end.\n";
    const { mine, theirs } = shared(body);
    const mountCollab = async (doc: Y.Doc) => {
      const root = document.createElement("div");
      document.body.append(root);
      const ed = await Milkdown.make()
        .config((ctx) => {
          ctx.set(rootCtx, root);
          configureWikiMarkdown(ctx);
        })
        .use(wikiMarkdownPlugins)
        .use(collab)
        .create();
      ed.action((ctx) => {
        ctx.get(collabServiceCtx).bindDoc(doc).connect();
      });
      return {
        ed,
        view: () => ed.action((ctx) => ctx.get(editorViewCtx)),
        cleanup: async () => {
          await ed.destroy();
          root.remove();
        },
      };
    };

    const a = await mountCollab(mine);
    const b = await mountCollab(theirs);
    try {
      const viewA = a.view();
      const viewB = b.view();
      const strong = viewA.state.schema.marks.strong;
      expect(strong).toBeDefined();
      if (!strong) return;

      // 1. Applying strong directly onto `@(vanr:person:usr_1)` leaves both tabs unchanged and identical.
      viewA.dispatch(viewA.state.tr.addMark(6, 7, strong.create()));
      expect(viewA.state.doc.toJSON()).toEqual(viewB.state.doc.toJSON());
      expect(markdownOf(mine)).toBe(body);

      // 2. Selecting from "Ping " through "@(vanr:person:usr_1) and [[Guide]] now." strips marks from atoms
      // while syncing strong on surrounding text identically across both tabs.
      const paraEnd = viewA.state.doc.firstChild?.nodeSize ?? 1;
      const tr = viewA.state.tr
        .setSelection(TextSelection.create(viewA.state.doc, 1, paraEnd - 1))
        .addMark(1, paraEnd - 1, strong.create());
      viewA.dispatch(tr);

      for (const doc of [viewA.state.doc, viewB.state.doc]) {
        doc.descendants((node) => {
          if (node.type.name === "wiki_mention" || node.type.name === "wiki_link") {
            expect(node.marks).toEqual([]);
          }
        });
      }
      expect(viewA.state.doc.toJSON()).toEqual(viewB.state.doc.toJSON());
      expect(markdownOf(mine)).toBe(markdownOf(theirs));
      expect(markdownOf(mine)).toContain("**Ping** @(vanr:person:usr_1) **and** [[Guide]] **now.**");
    } finally {
      await a.cleanup();
      await b.cleanup();
    }
  });

  test("proposals align on ==x=42==, toggle, and multi-line opaque blockquote wrapper (S2/S4/S11)", async () => {
    const docBody = [
      "Value ==x=42== here.",
      "",
      "<details><summary>Check</summary>",
      "",
      "Inside body.",
      "",
      "</details>",
      "",
      "> **Review",
      "> @(vanr:person:usr_1)** today.",
      "",
      "The end.",
      "",
    ].join("\n");
    const { mine } = shared(docBody);
    const editor = await open(
      mine,
      asksOn(
        docBody,
        ["Value ==x=42== here.", "Value ==x=99== here."],
        ["Inside body.", "Inside updated."],
        ["> @(vanr:person:usr_1)** today.", "> @(vanr:person:usr_1)** tomorrow."],
      ),
    );
    expect(editor.shown()).toEqual(["change p/0", "change p/1", "change p/2"]);
    expect(editor.edited()).toEqual([]);
  });
});

/** Mounts an interactive editor with ref access for selection and block-menu tests. */
async function openInteractive(
  body: string,
  options: { editable?: boolean; onComment?: (picked: Picked) => void; doc?: Y.Doc } = {},
) {
  const { mine, theirs } = options.doc ? { mine: options.doc, theirs: options.doc } : shared(body);
  const source = {
    kind: "live" as const,
    live: { doc: mine, provider: { awareness: null } } as unknown as Live,
  };
  const ref = createRef<EditorHandle>();
  const editable = options.editable ?? true;
  const renderTree = (isEditable: boolean) => (
    <LocaleProvider initial="en" store={memoryStore()}>
      <Editor
        ref={ref}
        source={source}
        editable={isEditable}
        label="Text"
        pages={[]}
        hooks={hooks}
        proposed={none(body)}
        renderChange={() => null}
        onComment={options.onComment}
      />
    </LocaleProvider>
  );
  const view = await act(async () => render(renderTree(editable)));
  const text = await within(view.container).findByRole("textbox", { name: "Text" });
  if (body.trim() !== "") {
    await waitFor(() => expect((ref.current?.readMarkdown() ?? "").trim()).not.toBe(""));
  }
  const selectSubstring = async (needle: string) => {
    const doc = parse(ref.current?.readMarkdown() ?? body);
    let found: { from: number; to: number } | null = null;
    doc.descendants((node, pos) => {
      if (found !== null || !node.isText || !node.text) return;
      const idx = node.text.indexOf(needle);
      if (idx >= 0) found = { from: pos + idx, to: pos + idx + needle.length };
    });
    if (found === null) throw new Error(`substring "${needle}" not found`);
    const target = found as { from: number; to: number };
    await act(async () => {
      ref.current?.selectRange(target.from, target.to);
    });
    return target;
  };
  return {
    doc: mine,
    peer: theirs,
    ref,
    container: view.container,
    text,
    selectSubstring,
    setEditable: (next: boolean) => act(async () => view.rerender(renderTree(next))),
    markdown: () => markdownOf(mine),
    unmount: () => view.unmount(),
  };
}

describe("bubble menu", () => {
  test("validates safe link schemes and rejects dangerous ones", () => {
    for (const safe of [
      "https://example.com/docs",
      "http://example.com",
      "mailto:team@example.com",
      "/wiki/guide",
      "#section-1",
    ]) {
      expect(validateLinkUrl(safe)).toEqual({ ok: true, href: safe });
    }
    for (const unsafe of [
      "",
      "   ",
      "#",
      "//evil.example/phish",
      "/\\example.com",
      "https:example.org",
      "m ailto:team@example.org",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "/a\u0085b",
      "/a\u009fb",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
    ]) {
      expect(validateLinkUrl(unsafe)).toEqual({ ok: false });
    }
  });

  test("applies bold, italic, strikethrough, inline code, highlight, link, turn into, and comment in edit mode", async () => {
    const commented: Picked[] = [];
    const ed = await openInteractive("Alpha beta gamma delta epsilon zeta.\n\nSecond paragraph.\n", {
      editable: true,
      onComment: (picked) => commented.push(picked),
    });
    try {
      // Bold
      await ed.selectSubstring("Alpha");
      const toolbar = within(ed.container).getByRole("toolbar", { name: "Formatting" });
      const boldBtn = within(toolbar).getByRole("button", { name: "Bold" });
      expect(boldBtn.getAttribute("aria-pressed")).toBe("false");
      await act(async () => fireEvent.click(boldBtn));
      expect(ed.markdown()).toContain("**Alpha**");
      expect(within(toolbar).getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("true");

      // Italic
      await ed.selectSubstring("beta");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Italic" })));
      expect(ed.markdown()).toContain("*beta*");

      // Strikethrough
      await ed.selectSubstring("gamma");
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Strikethrough" })),
      );
      expect(ed.markdown()).toContain("~~gamma~~");

      // Inline code
      await ed.selectSubstring("delta");
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Inline code" })),
      );
      expect(ed.markdown()).toContain("`delta`");

      // Highlight (==...==)
      await ed.selectSubstring("epsilon");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Highlight" })));
      expect(ed.markdown()).toContain("==epsilon==");
      expect(ed.text.querySelector("mark.wiki-highlight")?.textContent).toBe("epsilon");

      // Link: reject dangerous scheme, then insert safe URL, edit it, and remove it.
      await ed.selectSubstring("zeta");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Link" })));
      const urlInput = within(ed.container).getByRole("textbox", { name: "Link URL" });
      await act(async () => {
        fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
        fireEvent.click(within(ed.container).getByRole("button", { name: "Apply link" }));
      });
      expect(within(ed.container).getByRole("alert").textContent).toContain("https://");
      expect(ed.markdown()).not.toContain("javascript:");

      await act(async () => {
        fireEvent.change(urlInput, { target: { value: "https://example.com" } });
        fireEvent.click(within(ed.container).getByRole("button", { name: "Apply link" }));
      });
      expect(ed.markdown()).toContain("[zeta](https://example.com)");

      // Edit existing link
      await ed.selectSubstring("zeta");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Link" })));
      const editInput = within(ed.container).getByRole("textbox", { name: "Link URL" }) as HTMLInputElement;
      expect(editInput.value).toBe("https://example.com");
      await act(async () => {
        fireEvent.change(editInput, { target: { value: "/docs/page" } });
        fireEvent.click(within(ed.container).getByRole("button", { name: "Apply link" }));
      });
      expect(ed.markdown()).toContain("[zeta](/docs/page)");

      // Remove existing link
      await ed.selectSubstring("zeta");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Link" })));
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Remove link" })),
      );
      expect(ed.markdown()).not.toContain("[zeta]");

      // Turn into from bubble menu
      await ed.selectSubstring("Second paragraph");
      await act(async () => fireEvent.click(within(ed.container).getByRole("button", { name: "Turn into" })));
      const turnMenu = within(ed.container).getByRole("menu", { name: "Turn into" });
      await act(async () => fireEvent.click(within(turnMenu).getByRole("menuitem", { name: "Heading 2" })));
      expect(ed.markdown()).toContain("## Second paragraph.");

      // Comment on selection from bubble menu
      await ed.selectSubstring("Second paragraph");
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Comment on the selection" })),
      );
      expect(commented).toHaveLength(1);
      expect(commented[0]?.quote).toBe("Second paragraph");
    } finally {
      ed.unmount();
    }
  });

  test("does not show formatting bubble menu inside code blocks and closes on Escape or collapsed selection", async () => {
    const ed = await openInteractive("Plain line.\n\n```ts\nconst x = 1;\n```\n", { editable: true });
    try {
      await ed.selectSubstring("const x");
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();

      await ed.selectSubstring("Plain");
      const toolbar = within(ed.container).getByRole("toolbar", { name: "Formatting" });
      await act(async () => fireEvent.keyDown(toolbar, { key: "Escape" }));
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();

      // Selecting a different word reopens it, collapsing selection closes it.
      await ed.selectSubstring("line");
      expect(within(ed.container).getByRole("toolbar", { name: "Formatting" })).toBeDefined();
      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
      });
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("read-only mode shows only Comment on the selection with zero editing buttons or lateral handle", async () => {
    const commented: Picked[] = [];
    const ed = await openInteractive("Read this carefully.\n", {
      editable: false,
      onComment: (picked) => commented.push(picked),
    });
    try {
      expect(within(ed.container).queryByRole("button", { name: "Add block below" })).toBeNull();
      expect(within(ed.container).queryByRole("button", { name: "Block actions" })).toBeNull();

      await ed.selectSubstring("carefully");
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();
      expect(within(ed.container).queryByRole("button", { name: "Bold" })).toBeNull();
      const commentBtn = within(ed.container).getByRole("button", { name: "Comment on the selection" });
      await act(async () => fireEvent.click(commentBtn));
      expect(commented).toHaveLength(1);
      expect(commented[0]?.quote).toBe("carefully");
    } finally {
      ed.unmount();
    }
  });
});

describe("lateral block handle and BlockMenu", () => {
  test("+ button inserts an empty paragraph below, opens the / menu, and Escape leaves zero residual text", async () => {
    const ed = await openInteractive("First block.\n\nSecond block.\n", { editable: true });
    try {
      // Place cursor in the first block, then click "+".
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      const slashMenu = within(ed.container).getByRole("listbox", { name: "Turn into" });
      expect(slashMenu).toBeDefined();

      // Pressing Escape dismisses the `/` menu without leaving `/` or any stray text.
      await act(async () => fireEvent.keyDown(ed.text, { key: "Escape" }));
      expect(within(ed.container).queryByRole("listbox")).toBeNull();
      const paragraphs = ed.text.querySelectorAll("p");
      expect(paragraphs.length).toBe(3);
      expect(paragraphs[1]?.textContent).toBe("");
      expect(ed.text.textContent).not.toContain("/");

      // Clicking `+` again and picking Heading 1 turns the inserted paragraph into a heading.
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      const option = within(ed.container).getByRole("option", { name: "Heading 1" });
      await act(async () => fireEvent.mouseDown(option));
      expect(ed.text.querySelector("h1")).not.toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("grip click opens BlockMenu: Turn into (Heading, Checklist, Toggle), Duplicate, Move up/down with disabled extremes, Delete, and Escape", async () => {
    const ed = await openInteractive("First block.\n\nSecond block.\n", { editable: true });
    try {
      const grip = () => within(ed.container).getByRole("button", { name: "Block actions" });

      // Open on first block: Move up disabled, Move down enabled.
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () => fireEvent.click(grip()));
      const menu = () => within(ed.container).getByRole("menu", { name: "Block actions" });
      expect((within(menu()).getByRole("menuitem", { name: "Move up" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect(
        (within(menu()).getByRole("menuitem", { name: "Move down" }) as HTMLButtonElement).disabled,
      ).toBe(false);

      // Move first block down -> now it is last, so Move down becomes disabled and Move up enabled.
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Move down" })));
      expect(ed.markdown()).toBe("Second block.\n\nFirst block.\n");
      expect(
        (within(menu()).getByRole("menuitem", { name: "Move down" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect((within(menu()).getByRole("menuitem", { name: "Move up" }) as HTMLButtonElement).disabled).toBe(
        false,
      );

      // Move it back up -> order restored.
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Move up" })));
      expect(ed.markdown()).toBe("First block.\n\nSecond block.\n");

      // Escape closes BlockMenu cleanly.
      await act(async () => fireEvent.keyDown(menu(), { key: "Escape" }));
      expect(within(ed.container).queryByRole("menu", { name: "Block actions" })).toBeNull();

      // Turn into Heading 2, then Checklist, then Toggle.
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () => fireEvent.click(grip()));
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Heading 2" })));
      expect(ed.markdown()).toBe("## First block.\n\nSecond block.\n");

      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () => fireEvent.click(grip()));
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Task list" })));
      expect(ed.markdown()).toBe("- [ ] First block.\n\nSecond block.\n");

      await act(async () => {
        ed.ref.current?.selectRange(4, 4);
      });
      await act(async () => fireEvent.click(grip()));
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Toggle" })));
      expect(ed.markdown()).toBe("<details><summary>First block.</summary>\n\n</details>\n\nSecond block.\n");
      expect(ed.text.querySelector("details.wiki-toggle")).not.toBeNull();

      // Duplicate the toggle block.
      await act(async () => {
        ed.ref.current?.selectRange(3, 3);
      });
      await act(async () => fireEvent.click(grip()));
      await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Duplicate" })));
      expect(ed.text.querySelectorAll("details.wiki-toggle")).toHaveLength(2);

      // Delete blocks until only one remains, then delete the last block: leaves a valid empty paragraph.
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          ed.ref.current?.selectRange(2, 2);
        });
        await act(async () => fireEvent.click(grip()));
        await act(async () => fireEvent.click(within(menu()).getByRole("menuitem", { name: "Delete" })));
      }
      expect(ed.text.querySelectorAll("p").length).toBeGreaterThanOrEqual(1);
      expect(ed.markdown().trim()).toBe("");
    } finally {
      ed.unmount();
    }
  });

  test("dragging the grip does not open BlockMenu", async () => {
    const ed = await openInteractive("Draggable block.\n", { editable: true });
    try {
      const handle = ed.container.querySelector(".wiki-editor__handle") as HTMLElement;
      const grip = within(ed.container).getByRole("button", { name: "Block actions" });
      await act(async () => {
        fireEvent.mouseDown(grip);
        fireEvent.dragStart(handle);
        fireEvent.click(grip);
      });
      expect(within(ed.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S1/A2: BlockMenu closes on any remote Yjs edit instead of acting on a shifted block", async () => {
    const ed = await openInteractive("Alpha\n\nBeta\n\nGamma\n", { editable: true });
    try {
      await ed.selectSubstring("Beta");
      await act(async () => {
        const sel = ed.ref.current?.readSelection();
        if (sel) ed.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Block actions" })),
      );
      expect(within(ed.container).getByRole("menu", { name: "Block actions" })).toBeDefined();

      // Remote peer prefixes Alpha while BlockMenu is open on Beta -> menu closes cleanly.
      await act(async () => typeAtBlock(ed.peer, 0, "Extended "));
      expect(within(ed.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(ed.markdown()).toBe("Extended Alpha\n\nBeta\n\nGamma\n");
    } finally {
      ed.unmount();
    }
  });

  test("S1/A2: BlockMenu closes automatically if its target block is deleted remotely", async () => {
    const ed = await openInteractive("Alpha\n\nBeta\n\nGamma\n", { editable: true });
    try {
      await ed.selectSubstring("Beta");
      await act(async () => {
        const sel = ed.ref.current?.readSelection();
        if (sel) ed.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Block actions" })),
      );
      expect(within(ed.container).getByRole("menu", { name: "Block actions" })).toBeDefined();

      // Remote peer deletes Beta (index 1).
      await act(async () => textOf(ed.peer).delete(1, 1));
      expect(within(ed.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(ed.markdown()).toBe("Alpha\n\nGamma\n");
    } finally {
      ed.unmount();
    }
  });

  test("S3/A1: switching to readonly after opening + closes the forced slash menu and blocks writes", async () => {
    const ed = await openInteractive("Alpha\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      expect(within(ed.container).getByRole("listbox", { name: "Turn into" })).toBeDefined();
      const before = ed.markdown();
      const written: Uint8Array[] = [];
      ed.doc.on("update", (u: Uint8Array) => written.push(u));

      // Page drops to read-only (e.g. lock / 4409).
      await ed.setEditable(false);
      expect(within(ed.container).queryByRole("listbox")).toBeNull();
      await act(async () => {
        fireEvent.keyDown(ed.text, { key: "Enter" });
        ed.ref.current?.insertText("should not write");
      });
      expect(written).toEqual([]);
      expect(ed.markdown()).toBe(before);
    } finally {
      ed.unmount();
    }
  });

  test("S2/A4 & A6 & A7: Turn into preserves inline atoms, splits multiline code blocks, handles quoted headings, rejects destructive conversions, and preserves md1 === md2", async () => {
    const assertFirstSecondRoundTrip = (md1: string) => {
      const md2 = serialize(parse(md1));
      expect(md2).toBe(md1);
    };

    // 1. Paragraph with wiki_link, wiki_mention, wiki_raw -> Code block & Toggle preserve all atoms.
    const atomsBody = "See [[Plan]] with @(vanr:person:usr_1) and #tag.\n";
    const edCode = await openInteractive(atomsBody, { editable: true });
    try {
      await act(async () => {
        edCode.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(edCode.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edCode.container).getByRole("menuitem", { name: "Code" })),
      );
      const codeMd = edCode.markdown();
      expect(codeMd).toContain("[[Plan]]");
      expect(codeMd).toContain("@(vanr:person:usr_1)");
      expect(codeMd).toContain("#tag");
      assertFirstSecondRoundTrip(codeMd);
    } finally {
      edCode.unmount();
    }

    const edToggle = await openInteractive(atomsBody, { editable: true });
    try {
      await act(async () => {
        edToggle.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(edToggle.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edToggle.container).getByRole("menuitem", { name: "Toggle" })),
      );
      const toggleMd = edToggle.markdown();
      expect(toggleMd).toContain("[[Plan]]");
      expect(toggleMd).toContain("@(vanr:person:usr_1)");
      expect(toggleMd).toContain("#tag");
      assertFirstSecondRoundTrip(toggleMd);
    } finally {
      edToggle.unmount();
    }

    // 2. Quoted list, quoted divider, and empty-summary toggle disable destructive heading/list conversions.
    const quotedList = "> - one\n> - two\n";
    const edQuotedList = await openInteractive(quotedList, { editable: true });
    try {
      await act(async () => {
        edQuotedList.ref.current?.selectRange(1, 1);
      });
      await act(async () =>
        fireEvent.click(within(edQuotedList.container).getByRole("button", { name: "Block actions" })),
      );
      const menu = within(edQuotedList.container).getByRole("menu", { name: "Block actions" });
      expect((within(menu).getByRole("menuitem", { name: "Heading 1" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect((within(menu).getByRole("menuitem", { name: "Heading 2" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    } finally {
      edQuotedList.unmount();
    }

    const quotedHr = "> ---\n";
    const edQuotedHr = await openInteractive(quotedHr, { editable: true });
    try {
      await act(async () => {
        edQuotedHr.ref.current?.selectRange(1, 1);
      });
      await act(async () =>
        fireEvent.click(within(edQuotedHr.container).getByRole("button", { name: "Block actions" })),
      );
      const menu = within(edQuotedHr.container).getByRole("menu", { name: "Block actions" });
      expect((within(menu).getByRole("menuitem", { name: "Task list" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect(
        (within(menu).getByRole("menuitem", { name: "Bulleted list" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    } finally {
      edQuotedHr.unmount();
    }

    const emptySummaryToggle =
      "<details><summary></summary>\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n</details>\n";
    const edEmptyToggle = await openInteractive(emptySummaryToggle, { editable: true });
    try {
      await act(async () => {
        edEmptyToggle.ref.current?.selectRange(1, 1);
      });
      await act(async () =>
        fireEvent.click(within(edEmptyToggle.container).getByRole("button", { name: "Block actions" })),
      );
      const menu = within(edEmptyToggle.container).getByRole("menu", { name: "Block actions" });
      expect((within(menu).getByRole("menuitem", { name: "Heading 1" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect((within(menu).getByRole("menuitem", { name: "Heading 2" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect((within(menu).getByRole("menuitem", { name: "Heading 3" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    } finally {
      edEmptyToggle.unmount();
    }

    // 3. A6: Quoted heading `> # Plan` -> Task list emits `- [ ] Plan` with md1 === md2;
    // code block with blank line filters blank lines and whitespace-only code block disables Task list.
    const edQuotedHeading = await openInteractive("> # Plan\n", { editable: true });
    try {
      await act(async () => {
        edQuotedHeading.ref.current?.selectRange(3, 3);
      });
      await act(async () =>
        fireEvent.click(within(edQuotedHeading.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edQuotedHeading.container).getByRole("menuitem", { name: "Task list" })),
      );
      expect(edQuotedHeading.markdown()).toBe("- [ ] Plan\n");
      assertFirstSecondRoundTrip(edQuotedHeading.markdown());
    } finally {
      edQuotedHeading.unmount();
    }

    const edCodeBlankTask = await openInteractive("```\nAlpha\n\nBravo\n```\n", { editable: true });
    try {
      await act(async () => {
        edCodeBlankTask.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(edCodeBlankTask.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edCodeBlankTask.container).getByRole("menuitem", { name: "Task list" })),
      );
      expect(edCodeBlankTask.markdown()).toBe("- [ ] Alpha\n- [ ] Bravo\n");
      assertFirstSecondRoundTrip(edCodeBlankTask.markdown());
    } finally {
      edCodeBlankTask.unmount();
    }

    const edWhitespaceCode = await openInteractive("```\n   \n\n  \n```\n", { editable: true });
    try {
      await act(async () => {
        edWhitespaceCode.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(edWhitespaceCode.container).getByRole("button", { name: "Block actions" })),
      );
      const menu = within(edWhitespaceCode.container).getByRole("menu", { name: "Block actions" });
      expect((within(menu).getByRole("menuitem", { name: "Task list" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    } finally {
      edWhitespaceCode.unmount();
    }

    // 4. A7: Multiline code blocks (including #tag and URLs) -> Heading 3 and Toggle keep md1 === md2.
    for (const [source, expectedH3, expectedToggle] of [
      [
        "```\nAlpha\nBravo\n```\n",
        "### Alpha\n\nBravo\n",
        "<details><summary>Alpha</summary>\n\nBravo\n\n</details>\n",
      ],
      [
        "```\nAlpha\n#tag\n```\n",
        "### Alpha\n\n#tag\n",
        "<details><summary>Alpha</summary>\n\n#tag\n\n</details>\n",
      ],
      [
        "```\nAlpha\nhttps://example.com\n```\n",
        "### Alpha\n\n<https://example.com>\n",
        "<details><summary>Alpha</summary>\n\n<https://example.com>\n\n</details>\n",
      ],
    ] as const) {
      const edH3 = await openInteractive(source, { editable: true });
      try {
        await act(async () => {
          edH3.ref.current?.selectRange(2, 2);
        });
        await act(async () =>
          fireEvent.click(within(edH3.container).getByRole("button", { name: "Block actions" })),
        );
        await act(async () =>
          fireEvent.click(within(edH3.container).getByRole("menuitem", { name: "Heading 3" })),
        );
        expect(edH3.markdown()).toBe(expectedH3);
        assertFirstSecondRoundTrip(edH3.markdown());
      } finally {
        edH3.unmount();
      }

      const edT = await openInteractive(source, { editable: true });
      try {
        await act(async () => {
          edT.ref.current?.selectRange(2, 2);
        });
        await act(async () =>
          fireEvent.click(within(edT.container).getByRole("button", { name: "Block actions" })),
        );
        await act(async () =>
          fireEvent.click(within(edT.container).getByRole("menuitem", { name: "Toggle" })),
        );
        expect(edT.markdown()).toBe(expectedToggle);
        assertFirstSecondRoundTrip(edT.markdown());
      } finally {
        edT.unmount();
      }
    }
  });

  test("A3: deleting a nested 2nd list item or 2nd blockquote paragraph preserves the 1st sibling", async () => {
    const edList = await openInteractive("- First item\n- Second item\n", { editable: true });
    try {
      await edList.selectSubstring("Second item");
      await act(async () => {
        const sel = edList.ref.current?.readSelection();
        if (sel) edList.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edList.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edList.container).getByRole("menuitem", { name: "Delete" })),
      );
      expect(edList.markdown()).toBe("- First item\n");
    } finally {
      edList.unmount();
    }

    const edQuote = await openInteractive("> First quote.\n>\n> Second quote.\n", { editable: true });
    try {
      await edQuote.selectSubstring("Second quote.");
      await act(async () => {
        const sel = edQuote.ref.current?.readSelection();
        if (sel) edQuote.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edQuote.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edQuote.container).getByRole("menuitem", { name: "Delete" })),
      );
      expect(edQuote.markdown()).toBe("> First quote.\n");
    } finally {
      edQuote.unmount();
    }
  });

  test("S4: forced slash trigger clears permanently after typing non-matching text and never reopens when moving cursor back", async () => {
    const ed = await openInteractive("Intro.\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      expect(within(ed.container).getByRole("listbox", { name: "Turn into" })).toBeDefined();

      // Type "Heading into town" character/chunk by chunk: space clears the forced trigger permanently.
      await act(async () => {
        ed.ref.current?.insertText("Heading");
      });
      expect(within(ed.container).getByRole("listbox", { name: "Turn into" })).toBeDefined();

      await act(async () => {
        ed.ref.current?.insertText(" into town");
      });
      expect(within(ed.container).queryByRole("listbox")).toBeNull();

      // Move cursor right after "Heading": the slash menu must stay closed.
      const range = await ed.selectSubstring("Heading");
      await act(async () => {
        ed.ref.current?.selectRange(range.to, range.to);
      });
      expect(within(ed.container).queryByRole("listbox")).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S5: BlockMenu keeps focus after mouseup/requestAnimationFrame and closes on Escape from activeElement", async () => {
    const ed = await openInteractive("Alpha\n\nBeta\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      const grip = within(ed.container).getByRole("button", { name: "Block actions" });
      await act(async () => {
        fireEvent.mouseDown(grip);
        fireEvent.mouseUp(grip);
        fireEvent.click(grip);
      });
      // Advance animation frames to verify Milkdown's mouseup handler does not steal focus.
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const menu = within(ed.container).getByRole("menu", { name: "Block actions" });
      expect(menu.contains(document.activeElement)).toBe(true);

      await act(async () => {
        fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      });
      expect(within(ed.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S6: moving a block up preserves the relative TextSelection inside that block", async () => {
    const ed = await openInteractive("Alpha\n\nBeta\n\nGamma\n", { editable: true });
    try {
      await ed.selectSubstring("et");
      const grip = within(ed.container).getByRole("button", { name: "Block actions" });
      await act(async () => {
        fireEvent.mouseDown(grip);
        fireEvent.mouseUp(grip);
        fireEvent.click(grip);
      });
      const menu = within(ed.container).getByRole("menu", { name: "Block actions" });
      await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Move up" })));
      expect(ed.markdown()).toBe("Beta\n\nAlpha\n\nGamma\n");
      expect(ed.ref.current?.readSelection()?.text).toBe("et");
    } finally {
      ed.unmount();
    }
  });

  test("S7: NodeSelection on a paragraph or code block never opens BubbleMenu", async () => {
    const ed = await openInteractive("Alpha\n\n```ts\nconst x = 1;\n```\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectNode(0);
      });
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();

      // Code block starts right after "Alpha" paragraph (nodeSize = 7).
      await act(async () => {
        ed.ref.current?.selectNode(7);
      });
      expect(within(ed.container).queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S8/A11: converting H4-H6 to Heading 3 produces ### instead of no-op", async () => {
    const ed = await openInteractive("###### Six\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("menuitem", { name: "Heading 3" })),
      );
      expect(ed.markdown()).toBe("### Six\n");
    } finally {
      ed.unmount();
    }
  });

  test("S1/A2 (round 4): remote move, synced two-editor identical duplicate delete, and local move + remote prefix close BlockMenu safely", async () => {
    // (a) Peer moves Beta down by rewriting Yjs element text at indices 1 and 2 (as y-prosemirror does).
    const edMove = await openInteractive("Alpha\n\nBeta\n\nGamma\n", { editable: true });
    try {
      await edMove.selectSubstring("Beta");
      await act(async () => {
        const sel = edMove.ref.current?.readSelection();
        if (sel) edMove.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edMove.container).getByRole("button", { name: "Block actions" })),
      );
      expect(within(edMove.container).getByRole("menu", { name: "Block actions" })).toBeDefined();

      // Peer swaps Beta and Gamma in-place on the existing Y.XmlElements.
      await act(async () => {
        edMove.peer.transact(() => {
          typeAtBlock(edMove.peer, 1, "Gamma", true);
          typeAtBlock(edMove.peer, 2, "Beta", true);
        });
      });
      expect(within(edMove.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(edMove.markdown()).toBe("Alpha\n\nGamma\n\nBeta\n");
    } finally {
      edMove.unmount();
    }

    // (b) Two synced editors with Alpha, Beta, Beta, Gamma: both open BlockMenu on the first Beta;
    // deleting in the second editor closes the first editor's BlockMenu immediately and keeps one Beta.
    const dupBody = "Alpha\n\nBeta\n\nBeta\n\nGamma\n";
    const { mine, theirs } = shared(dupBody);
    const first = await openInteractive(dupBody, { editable: true, doc: mine });
    const second = await openInteractive(dupBody, { editable: true, doc: theirs });
    try {
      for (const ed of [first, second]) {
        await ed.selectSubstring("Beta");
        await act(async () => {
          const sel = ed.ref.current?.readSelection();
          if (sel) ed.ref.current?.selectRange(sel.from, sel.from);
        });
        await act(async () =>
          fireEvent.click(within(ed.container).getByRole("button", { name: "Block actions" })),
        );
        expect(within(ed.container).getByRole("menu", { name: "Block actions" })).toBeDefined();
      }

      await act(async () =>
        fireEvent.click(within(second.container).getByRole("menuitem", { name: "Delete" })),
      );
      expect(within(first.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(within(second.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(first.markdown()).toBe("Alpha\n\nBeta\n\nGamma\n");
      expect(second.markdown()).toBe("Alpha\n\nBeta\n\nGamma\n");
    } finally {
      second.unmount();
      first.unmount();
    }

    // (c) Local Move down keeps BlockMenu open on Beta, then a remote prefix in Alpha closes it immediately.
    const edLocalThenRemote = await openInteractive("Alpha\n\nBeta\n\nGamma\n", { editable: true });
    try {
      await edLocalThenRemote.selectSubstring("Beta");
      await act(async () => {
        const sel = edLocalThenRemote.ref.current?.readSelection();
        if (sel) edLocalThenRemote.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edLocalThenRemote.container).getByRole("button", { name: "Block actions" })),
      );
      const menu = within(edLocalThenRemote.container).getByRole("menu", { name: "Block actions" });
      await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Move down" })));
      expect(edLocalThenRemote.markdown()).toBe("Alpha\n\nGamma\n\nBeta\n");
      expect(within(edLocalThenRemote.container).getByRole("menu", { name: "Block actions" })).toBeDefined();

      await act(async () => typeAtBlock(edLocalThenRemote.peer, 0, "Extended "));
      expect(within(edLocalThenRemote.container).queryByRole("menu", { name: "Block actions" })).toBeNull();
      expect(edLocalThenRemote.markdown()).toBe("Extended Alpha\n\nGamma\n\nBeta\n");
    } finally {
      edLocalThenRemote.unmount();
    }
  });

  test("A3 (round 3): nested list item delete preserves parent/siblings and middle task -> bullet preserves sibling checkboxes", async () => {
    const edNested = await openInteractive("- Alpha\n  - Bravo\n- Charlie\n", { editable: true });
    try {
      await edNested.selectSubstring("Bravo");
      await act(async () => {
        const sel = edNested.ref.current?.readSelection();
        if (sel) edNested.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edNested.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edNested.container).getByRole("menuitem", { name: "Delete" })),
      );
      expect(edNested.markdown()).toBe("- Alpha\n- Charlie\n");
    } finally {
      edNested.unmount();
    }

    const edTasks = await openInteractive("- [ ] First\n- [ ] Second\n- [ ] Third\n", { editable: true });
    try {
      await edTasks.selectSubstring("Second");
      await act(async () => {
        const sel = edTasks.ref.current?.readSelection();
        if (sel) edTasks.ref.current?.selectRange(sel.from, sel.from);
      });
      await act(async () =>
        fireEvent.click(within(edTasks.container).getByRole("button", { name: "Block actions" })),
      );
      await act(async () =>
        fireEvent.click(within(edTasks.container).getByRole("menuitem", { name: "Bulleted list" })),
      );
      expect(edTasks.markdown()).toBe("- [ ] First\n- Second\n- [ ] Third\n");
    } finally {
      edTasks.unmount();
    }
  });

  test("A7 (round 3): exhaustive md1 === md2 idempotency matrix across turnBlockInto, duplicateBlock, moveBlock, and deleteBlock", async () => {
    const fixtures: { name: string; md: string; hintText?: string; hintPos?: number }[] = [
      { name: "code-with-tag", md: "```\nAlpha\n#tag\n```\n", hintPos: 0 },
      { name: "code-with-url", md: "```\nAlpha\nhttps://example.com\n```\n", hintPos: 0 },
      { name: "code-with-blank", md: "```\nAlpha\n\nBravo\n```\n", hintPos: 0 },
      { name: "code-whitespace-only", md: "```\n   \n\n  \n```\n", hintPos: 0 },
      {
        name: "para-atoms-marks",
        md: "See [[Plan]] with @(vanr:person:usr_1) and #tag and **bold** ==hi==.\n",
        hintPos: 0,
      },
      { name: "heading-h6", md: "###### Six\n", hintPos: 0 },
      { name: "quote-two-paras", md: "> Alpha\n>\n> Bravo\n", hintPos: 0 },
      { name: "quote-soft-break", md: "> Alpha\n> Bravo\n", hintPos: 0 },
      { name: "quote-heading", md: "> # Plan\n", hintPos: 0 },
      { name: "quote-list", md: "> - one\n> - two\n", hintPos: 0 },
      { name: "quote-divider", md: "> ---\n", hintPos: 0 },
      { name: "nested-list-inner", md: "- Alpha\n  - Bravo\n- Charlie\n", hintText: "Bravo" },
      {
        name: "nested-list-split-first",
        md: "- Alpha\n  - Bravo\n  - Delta\n- Charlie\n",
        hintText: "Bravo",
      },
      {
        name: "nested-list-split-second",
        md: "- Alpha\n  - Bravo\n  - Delta\n- Charlie\n",
        hintText: "Delta",
      },
      {
        name: "nested-list-two-levels-first",
        md: "- Root\n  - Alpha\n    - Bravo\n    - Delta\n  - Charlie\n",
        hintText: "Bravo",
      },
      {
        name: "nested-list-two-levels-second",
        md: "- Root\n  - Alpha\n    - Bravo\n    - Delta\n  - Charlie\n",
        hintText: "Delta",
      },
      { name: "task-list-middle", md: "- [ ] First\n- [ ] Second\n- [ ] Third\n", hintText: "Second" },
      {
        name: "toggle-with-summary",
        md: "<details><summary>Title</summary>\n\nBody\n\n</details>\n",
        hintPos: 0,
      },
      {
        name: "toggle-empty-summary-table",
        md: "<details><summary></summary>\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n</details>\n",
        hintPos: 0,
      },
      { name: "table", md: "| A | B |\n| - | - |\n| 1 | 2 |\n", hintPos: 0 },
      { name: "divider", md: "---\n\nAfter.\n", hintPos: 0 },
      { name: "two-blocks-move", md: "First.\n\nSecond.\n", hintPos: 0 },
    ];

    const host = document.createElement("div");
    document.body.append(host);
    const ed = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .create();

    const failures: string[] = [];
    let acceptedCases = 0;

    try {
      ed.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const codec = { parse: ctx.get(parserCtx), serialize: ctx.get(serializerCtx) };

        const loadAndLocate = (fixture: (typeof fixtures)[number]): number => {
          const parsed = codec.parse(fixture.md);
          view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, parsed.content));
          if (fixture.hintPos !== undefined) return fixture.hintPos;
          let found = 0;
          if (fixture.hintText !== undefined) {
            view.state.doc.descendants((node, pos) => {
              if (found === 0 && node.isText && node.text?.includes(fixture.hintText as string)) {
                found = pos;
              }
            });
          }
          return found;
        };

        const checkIdempotent = (label: string) => {
          view.state.doc.check();
          const md1 = codec.serialize(view.state.doc);
          const reparsed = codec.parse(md1);
          const md2 = codec.serialize(reparsed);
          acceptedCases += 1;
          if (md1 !== md2) {
            failures.push(`${label}: md1=${JSON.stringify(md1)} !== md2=${JSON.stringify(md2)}`);
          }
          reparsed.descendants((node) => {
            if (node.type.name === "html") {
              const raw = `${String(node.attrs.value ?? "")}${node.textContent}`;
              if (raw.includes("</details>")) {
                failures.push(`${label}: reparsed html node absorbed </details>: ${JSON.stringify(raw)}`);
              }
            }
          });
        };

        for (const fixture of fixtures) {
          for (const kind of ALL_TURN_INTO_KINDS) {
            const pos = loadAndLocate(fixture);
            const ok = turnBlockInto(view, pos, kind, undefined, codec);
            if (ok) checkIdempotent(`${fixture.name} -> turnInto(${kind})`);
          }
          {
            const pos = loadAndLocate(fixture);
            if (duplicateBlock(view, pos) !== null) checkIdempotent(`${fixture.name} -> duplicate`);
          }
          for (const dir of ["up", "down"] as const) {
            const pos = loadAndLocate(fixture);
            if (moveBlock(view, pos, dir) !== null) checkIdempotent(`${fixture.name} -> move(${dir})`);
          }
          {
            const pos = loadAndLocate(fixture);
            if (deleteBlock(view, pos)) checkIdempotent(`${fixture.name} -> delete`);
          }
        }
      });
    } finally {
      await ed.destroy();
      host.remove();
    }

    expect(acceptedCases).toBeGreaterThan(100);
    expect(failures).toEqual([]);
  });
});

describe("inline comment highlights and heading updates", () => {
  const makeComment = (
    id: string,
    anchor: WikiComment["anchor"],
    status: WikiComment["status"] = "open",
  ): WikiComment => ({
    id,
    parentId: null,
    author: { type: "person", id: "usr_jonas" },
    body: `Comment ${id}`,
    anchor,
    anchorState: anchor === null ? null : "ok",
    status,
    agentId: null,
    handledBy: null,
    handledAt: null,
    createdAt: "2026-11-14T10:00:00.000Z",
  });

  test("highlights only the 2nd occurrence of a repeated word, omits resolved/ambiguous/orphan, coexists with proposals, and emits zero Yjs updates", async () => {
    const body =
      "# Overview\n\nCheck the valve on the left first.\n\n## Details\n\nThen inspect the valve on the right carefully.\n\nCover the oven. Then leave.\n";
    const { mine } = shared(body);
    let yUpdates = 0;
    mine.on("update", () => {
      yUpdates += 1;
    });

    const secondStart = body.lastIndexOf("valve");
    const secondAnchor = anchorAt(body, secondStart, "valve".length);
    const resolvedAnchor = anchorAt(body, body.indexOf("valve"), "valve".length);
    const ambiguousAnchor = { quote: "valve", prefix: "", suffix: "" };
    const orphanAnchor = { quote: "nonexistent phrase", prefix: "missing ", suffix: " end" };

    const comments: WikiComment[] = [
      makeComment("ann_second", secondAnchor, "open"),
      makeComment("ann_resolved", resolvedAnchor, "resolved"),
      makeComment("ann_ambiguous", ambiguousAnchor, "open"),
      makeComment("ann_orphan", orphanAnchor, "open"),
    ];

    const selected: string[] = [];
    const headingSnapshots: TocHeading[][] = [];
    const source = {
      kind: "live" as const,
      live: { doc: mine, provider: { awareness: null } } as unknown as Live,
    };
    const proposed = asksOn(body, ["Cover the oven.", "Cover the stove."]);

    const screenOf = (highlights: CommentHighlights) => (
      <LocaleProvider initial="en" store={memoryStore()}>
        <Editor
          source={source}
          editable
          label="Text"
          pages={[]}
          hooks={hooks}
          proposed={proposed}
          commentHighlights={highlights}
          onSelectComment={(id) => selected.push(id)}
          onHeadingsChange={(next) => headingSnapshots.push(next)}
          renderChange={(key, edited) => <p data-edited={edited}>change {key}</p>}
        />
      </LocaleProvider>
    );

    const view = await act(async () => render(screenOf({ body, comments, activeId: null })));
    const text = await within(view.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => {
      expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(1);
    });

    const marks = [...text.querySelectorAll<HTMLElement>(".wiki-comment-mark")];
    expect(marks).toHaveLength(1);
    const mark = marks[0] as HTMLElement;
    expect(mark.getAttribute("data-annotation-id")).toBe("ann_second");
    expect(mark.textContent).toBe("valve");
    expect(mark.closest("p")?.textContent).toContain("valve on the right carefully");
    expect(mark.hasAttribute("data-active")).toBe(false);

    // Proposals coexist cleanly without interference.
    expect(text.querySelectorAll(".wiki-proposed__old")).toHaveLength(1);
    expect(text.querySelector(".wiki-proposed__old")?.textContent).toBe("oven");

    // Clicking the highlight notifies onSelectComment.
    fireEvent.click(mark);
    expect(selected).toEqual(["ann_second"]);

    // Activating the comment updates its active class/attribute without touching Y.Doc.
    await act(async () => {
      view.rerender(screenOf({ body, comments, activeId: "ann_second" }));
    });
    await waitFor(() => {
      const activeMark = text.querySelector<HTMLElement>('[data-annotation-id="ann_second"]');
      expect(activeMark?.getAttribute("data-active")).toBe("true");
      expect(activeMark?.classList.contains("wiki-comment-mark--active")).toBe(true);
    });

    // Initial headings emitted for PageToc.
    expect(headingSnapshots.at(-1)?.map((h) => [h.level, h.text])).toEqual([
      [1, "Overview"],
      [2, "Details"],
    ]);

    // Zero Yjs updates emitted by rendering, updating, activating, or clicking highlights.
    expect(yUpdates).toBe(0);
    view.unmount();
  });

  test("preserves comment highlight after live edits in the same paragraph and updates headings live", async () => {
    const body = "# First\n\nCheck the valve now.\n\n## Second\n\nDone.\n";
    const { mine } = shared(body);
    const valveStart = body.indexOf("valve");
    const comments: WikiComment[] = [
      makeComment("ann_v", anchorAt(body, valveStart, "valve".length), "open"),
    ];
    const editorRef = createRef<EditorHandle>();
    const headingSnapshots: TocHeading[][] = [];
    const source = {
      kind: "live" as const,
      live: { doc: mine, provider: { awareness: null } } as unknown as Live,
    };

    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={editorRef}
            source={source}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(body)}
            commentHighlights={{ body, comments, activeId: null }}
            onHeadingsChange={(next) => headingSnapshots.push(next)}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const text = await within(view.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));

    // Edit the live document to add a prefix in the commented paragraph AND add a third heading.
    await act(async () => {
      editorRef.current?.setMarkdown(
        "# First\n\nPlease check the valve now.\n\n## Second\n\nDone.\n\n### Third\n",
      );
    });

    await waitFor(() => {
      const mark = text.querySelector<HTMLElement>('[data-annotation-id="ann_v"]');
      expect(mark?.textContent).toBe("valve");
    });
    expect(headingSnapshots.at(-1)?.map((h) => [h.level, h.text])).toEqual([
      [1, "First"],
      [2, "Second"],
      [3, "Third"],
    ]);
    view.unmount();
  });

  test("S1/A2: never migrates highlight across formatting mismatch on Yjs peer edit and drops highlight when inline atoms are inserted or altered", async () => {
    // (a) Left has **valve**, Right has plain valve. Replacing Right's valve with pump via a peer Y.Doc
    // must leave zero highlights (never jump to Left's **valve**).
    const bodyFormatting =
      "## Left\n\nCheck the **valve** before closing.\n\n## Right\n\nCheck the valve before closing.\n";
    const { mine, theirs } = shared(bodyFormatting);
    const rightValve = bodyFormatting.lastIndexOf("valve");
    const commentsFormatting: WikiComment[] = [
      makeComment("ann_right", anchorAt(bodyFormatting, rightValve, "valve".length), "open"),
    ];
    const sourceFormatting = {
      kind: "live" as const,
      live: { doc: mine, provider: { awareness: null } } as unknown as Live,
    };
    const view1 = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            source={sourceFormatting}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(bodyFormatting)}
            commentHighlights={{ body: bodyFormatting, comments: commentsFormatting, activeId: null }}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const text1 = await within(view1.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => expect(text1.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));
    expect(
      text1.querySelector('[data-annotation-id="ann_right"]')?.closest("p")?.querySelector("strong"),
    ).toBeNull();

    // Second Y.Doc peer replaces Right's "valve" with "pump" while keeping Left's "**valve**".
    const peerHost = document.createElement("div");
    document.body.appendChild(peerHost);
    const peerEditor = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, peerHost);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(collab)
      .create();
    try {
      await act(async () => {
        peerEditor.action((ctx) => {
          const service = ctx.get(collabServiceCtx);
          service.bindDoc(theirs);
          service.connect();
          const view = ctx.get(editorViewCtx);
          let targetPos: number | null = null;
          view.state.doc.descendants((node, pos) => {
            if (
              node.isText &&
              node.text?.includes("valve") &&
              !node.marks.some((m) => m.type.name === "strong")
            ) {
              targetPos = pos + node.text.indexOf("valve");
            }
          });
          if (targetPos === null) throw new Error("expected plain valve in peer doc");
          view.dispatch(view.state.tr.insertText("pump", targetPos, targetPos + "valve".length));
        });
      });
      await waitFor(() => expect(text1.textContent).toContain("Check the pump before closing."));
      expect(text1.querySelectorAll(".wiki-comment-mark")).toHaveLength(0);
    } finally {
      peerEditor.action((ctx) => ctx.get(collabServiceCtx).disconnect());
      await peerEditor.destroy();
      peerHost.remove();
      view1.unmount();
    }

    // (b1) target -> tar[[Wiki]]get drops highlight instead of matching across wiki_link atom.
    const bodyAtom = "Check target carefully.\n";
    const { mine: atomDoc } = shared(bodyAtom);
    const atomRef = createRef<EditorHandle>();
    const atomView = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={atomRef}
            source={{
              kind: "live",
              live: { doc: atomDoc, provider: { awareness: null } } as unknown as Live,
            }}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(bodyAtom)}
            commentHighlights={{
              body: bodyAtom,
              comments: [
                makeComment("ann_target", anchorAt(bodyAtom, bodyAtom.indexOf("target"), 6), "open"),
              ],
              activeId: null,
            }}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const atomText = await within(atomView.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => expect(atomText.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));
    await act(async () => {
      atomRef.current?.setMarkdown("Check tar[[Wiki]]get carefully.\n");
    });
    await waitFor(() => expect(atomText.querySelectorAll(".wiki-comment-mark")).toHaveLength(0));
    atomView.unmount();

    // (b2) Changing mention usr_1 -> usr_2 drops highlight instead of matching the altered atom.
    const bodyMention = "Ping @(vanr:person:usr_1) now.\n";
    const { mine: mentionDoc } = shared(bodyMention);
    const mentionRef = createRef<EditorHandle>();
    const phrase = "Ping @(vanr:person:usr_1) now";
    const mentionView = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={mentionRef}
            source={{
              kind: "live",
              live: { doc: mentionDoc, provider: { awareness: null } } as unknown as Live,
            }}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(bodyMention)}
            commentHighlights={{
              body: bodyMention,
              comments: [
                makeComment(
                  "ann_mention",
                  anchorAt(bodyMention, bodyMention.indexOf(phrase), phrase.length),
                  "open",
                ),
              ],
              activeId: null,
            }}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const mentionText = await within(mentionView.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => expect(mentionText.querySelectorAll(".wiki-comment-mark").length).toBeGreaterThan(0));
    await act(async () => {
      mentionRef.current?.setMarkdown("Ping @(vanr:person:usr_2) now.\n");
    });
    await waitFor(() => expect(mentionText.querySelectorAll(".wiki-comment-mark")).toHaveLength(0));
    mentionView.unmount();
  });

  test("S2/A1: overlapping comments preserve all IDs for scrollToComment and clicking inner range opens the innermost thread", async () => {
    const body = "Inspect the valve here carefully.\n";
    const { mine } = shared(body);
    const outerPhrase = "the valve here";
    const innerPhrase = "valve";
    const comments: WikiComment[] = [
      makeComment("ann_outer", anchorAt(body, body.indexOf(outerPhrase), outerPhrase.length), "open"),
      makeComment("ann_inner_1", anchorAt(body, body.indexOf(innerPhrase), innerPhrase.length), "open"),
      makeComment("ann_inner_2", anchorAt(body, body.indexOf(innerPhrase), innerPhrase.length), "open"),
    ];
    const selected: string[] = [];
    const editorRef = createRef<EditorHandle>();
    const scrolled: string[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute("data-annotation-ids") ?? this.textContent ?? "");
    };
    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={editorRef}
            source={{
              kind: "live",
              live: { doc: mine, provider: { awareness: null } } as unknown as Live,
            }}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(body)}
            commentHighlights={{ body, comments, activeId: null }}
            onSelectComment={(id) => selected.push(id)}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    try {
      const text = await within(view.container).findByRole("textbox", { name: "Text" });
      await waitFor(() =>
        expect(text.querySelectorAll(".wiki-comment-mark").length).toBeGreaterThanOrEqual(3),
      );

      // Both exact-same-span comments and the outer comment scroll cleanly.
      expect(editorRef.current?.scrollToComment("ann_outer")).toBe(true);
      expect(editorRef.current?.scrollToComment("ann_inner_1")).toBe(true);
      expect(editorRef.current?.scrollToComment("ann_inner_2")).toBe(true);
      expect(scrolled.length).toBe(3);

      // Clicking "valve" opens the innermost (shortest) comment, not the outer span.
      const valveMark = [...text.querySelectorAll<HTMLElement>(".wiki-comment-mark")].find(
        (el) => el.textContent === "valve",
      );
      expect(valveMark).toBeDefined();
      expect(valveMark?.getAttribute("data-annotation-ids")).toBe("ann_inner_1 ann_inner_2 ann_outer");
      fireEvent.click(valveMark as HTMLElement);
      expect(selected).toEqual(["ann_inner_1"]);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
      view.unmount();
    }
  });

  test("A3: typing with 500 open comments on a 3000-block document stays fast via tr.mapping", async () => {
    const body = "word\n\n".repeat(3000);
    const comments: WikiComment[] = [];
    for (let i = 0; i < 500; i++) {
      const offset = (i * 5 + 2) * 6; // "word\n\n" is 6 chars; spread across 3000 blocks
      comments.push(makeComment(`ann_perf_${i}`, anchorAt(body, offset, 4), "open"));
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const ed = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(commentHighlightsPlugin(() => undefined))
      .create();

    try {
      ed.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parsed = ctx.get(parserCtx)(body);
        const loaded = view.state.apply(
          view.state.tr.replaceWith(0, view.state.doc.content.size, parsed.content),
        );
        const withHighlights = loaded.apply(
          loaded.tr.setMeta(commentHighlightsKey, { body, comments, activeId: null }),
        );
        expect(commentHighlightsKey.getState(withHighlights)?.resolved.size).toBe(500);

        // Warm up once, then measure character insertion in EditorState.apply.
        const warm = withHighlights.apply(withHighlights.tr.insertText("a", 1));
        const start = performance.now();
        const afterType = warm.apply(warm.tr.insertText("b", 2));
        const elapsed = performance.now() - start;

        expect(commentHighlightsKey.getState(afterType)?.resolved.size).toBe(500);
        expect(elapsed).toBeLessThan(50);
      });
    } finally {
      await ed.destroy();
      host.remove();
    }
  });

  test("S1 (round 2): extended bold in another section never steals highlight after remote peer replaces the commented passage", async () => {
    const body =
      "## Left\n\nCheck the **valve before closing.**\n\n## Right\n\nCheck the valve before closing.\n";
    const { mine, theirs } = shared(body);
    const rightValve = body.lastIndexOf("valve");
    const rightAnchor = anchorAt(body, rightValve, "valve".length);
    const editorRef = createRef<EditorHandle>();
    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={editorRef}
            source={{
              kind: "live",
              live: { doc: mine, provider: { awareness: null } } as unknown as Live,
            }}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(body)}
            commentHighlights={{
              body,
              comments: [makeComment("ann_right_ext", rightAnchor, "open")],
              activeId: null,
            }}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    const text = await within(view.container).findByRole("textbox", { name: "Text" });
    await waitFor(() => expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));

    const peerHost = document.createElement("div");
    document.body.appendChild(peerHost);
    const peerEditor = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, peerHost);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(collab)
      .create();
    try {
      await act(async () => {
        peerEditor.action((ctx) => {
          const service = ctx.get(collabServiceCtx);
          service.bindDoc(theirs);
          service.connect();
          const v = ctx.get(editorViewCtx);
          let targetPos: number | null = null;
          v.state.doc.descendants((node, pos) => {
            if (
              node.isText &&
              node.text?.includes("valve") &&
              !node.marks.some((m) => m.type.name === "strong")
            ) {
              targetPos = pos + node.text.indexOf("valve");
            }
          });
          if (targetPos === null) throw new Error("expected plain valve in Right");
          v.dispatch(v.state.tr.insertText("pump", targetPos, targetPos + "valve".length));
        });
      });

      await waitFor(() => expect(text.textContent).toContain("Check the pump before closing."));
      expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(0);
      expect(editorRef.current?.scrollToComment("ann_right_ext")).toBe(false);
      // Matches server locate() returning null on the serialized live draft.
      expect(locate(markdownOf(mine), rightAnchor)).toBeNull();
    } finally {
      peerEditor.action((ctx) => ctx.get(collabServiceCtx).disconnect());
      await peerEditor.destroy();
      peerHost.remove();
      view.unmount();
    }
  });

  test("A2 (round 2): plain text quote never matches hidden syntax inside wiki_link or image atoms", async () => {
    const body = "target\n";
    const { mine } = shared(body);
    const editorRef = createRef<EditorHandle>();
    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <Editor
            ref={editorRef}
            source={{
              kind: "live",
              live: { doc: mine, provider: { awareness: null } } as unknown as Live,
            }}
            editable
            label="Text"
            pages={[]}
            hooks={hooks}
            proposed={none(body)}
            commentHighlights={{
              body,
              comments: [makeComment("ann_plain", anchorAt(body, 0, "target".length), "open")],
              activeId: null,
            }}
            renderChange={() => null}
          />
        </LocaleProvider>,
      ),
    );
    try {
      const text = await within(view.container).findByRole("textbox", { name: "Text" });
      await waitFor(() => expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(1));

      // Replacing plain `target` with `[[target|Other]]` must not highlight "Other".
      await act(async () => {
        editorRef.current?.setMarkdown("[[target|Other]]\n");
      });
      await waitFor(() => expect(text.textContent).toContain("Other"));
      expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(0);
      expect(editorRef.current?.scrollToComment("ann_plain")).toBe(false);

      // Replacing with `![dog](target.png)` must not highlight the image atom.
      await act(async () => {
        editorRef.current?.setMarkdown("![dog](target.png)\n");
      });
      await waitFor(() => expect(text.querySelector("img")).not.toBeNull());
      expect(text.querySelectorAll(".wiki-comment-mark")).toHaveLength(0);
      expect(editorRef.current?.scrollToComment("ann_plain")).toBe(false);
    } finally {
      view.unmount();
    }
  });

  test("A3 (round 2): restoring Bold mark steps or editing a multiline quote restores the inline highlight", async () => {
    const body = "Check target\n\nMore text here.\n\nSpare.\n";
    const targetAnchor = anchorAt(body, body.indexOf("target"), "target".length);
    const multiQuote = "target\n\nMore";
    const multiAnchor = anchorAt(body, body.indexOf(multiQuote), multiQuote.length);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const ed = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(commentHighlightsPlugin(() => undefined))
      .create();

    try {
      ed.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parsed = ctx.get(parserCtx)(body);
        view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, parsed.content));
        view.dispatch(
          view.state.tr.setMeta(commentHighlightsKey, {
            body,
            comments: [
              makeComment("ann_mark", targetAnchor, "open"),
              makeComment("ann_multi", multiAnchor, "open"),
            ],
            activeId: null,
          }),
        );
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_mark")).not.toBeNull();
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_multi")).not.toBeNull();

        // 1) Mark steps: edit `Spare.` -> `Spare!` so doc !== published, then toggle strong ON and OFF on `arg`.
        let spareDotPos = -1;
        let argPos = -1;
        view.state.doc.descendants((node, pos) => {
          if (node.isText && node.text?.includes("Spare.")) {
            spareDotPos = pos + node.text.indexOf(".");
          }
          if (node.isText && node.text?.includes("target")) {
            argPos = pos + node.text.indexOf("arg");
          }
        });
        expect(spareDotPos).toBeGreaterThan(0);
        expect(argPos).toBeGreaterThan(0);
        view.dispatch(view.state.tr.insertText("!", spareDotPos, spareDotPos + 1));

        const strong = view.state.schema.marks.strong;
        if (strong === undefined) throw new Error("expected strong mark in schema");
        view.dispatch(view.state.tr.addMark(argPos, argPos + 3, strong.create()));
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_mark")).toBeNull();

        view.dispatch(view.state.tr.removeMark(argPos, argPos + 3, strong));
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_mark")).not.toBeNull();

        // 2) Multiline quote: insert and delete 1 character inside `target` (only touching block 0).
        view.dispatch(view.state.tr.insertText("x", argPos, argPos));
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_multi")).toBeNull();

        view.dispatch(view.state.tr.delete(argPos, argPos + 1));
        expect(commentHighlightsKey.getState(view.state)?.resolved.get("ann_multi")).not.toBeNull();
      });
    } finally {
      await ed.destroy();
      host.remove();
    }
  });

  test("A3 (round 4): typing at pos 1 after 1-2 highlights become unmatched stays fast with minimal doc.nodesBetween calls", async () => {
    const body = "word\n\n".repeat(3000);
    const comments: WikiComment[] = [];
    for (let i = 0; i < 500; i++) {
      const offset = (i * 5 + 2) * 6;
      comments.push(makeComment(`ann_miss_${i}`, anchorAt(body, offset, 4), "open"));
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const ed = await Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(commentHighlightsPlugin(() => undefined))
      .create();

    try {
      ed.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parsed = ctx.get(parserCtx)(body);
        const loaded = view.state.apply(
          view.state.tr.replaceWith(0, view.state.doc.content.size, parsed.content),
        );
        const base = loaded.apply(
          loaded.tr.setMeta(commentHighlightsKey, { body, comments, activeId: null }),
        );
        const countNulls = (state: typeof base) =>
          [...(commentHighlightsKey.getState(state)?.resolved.values() ?? [])].filter((v) => v === null)
            .length;
        expect(countNulls(base)).toBe(0);

        const docProto = Object.getPrototypeOf(base.doc) as {
          nodesBetween: (...args: unknown[]) => unknown;
        };
        const origNodesBetween = docProto.nodesBetween;
        const measureKeystroke = (state: typeof base, pos: number) => {
          const warmed = state.apply(state.tr.insertText("a", pos));
          let topDocCalls = 0;
          docProto.nodesBetween = function (this: Node, ...args: unknown[]) {
            if (this.type.name === "doc") topDocCalls++;
            return origNodesBetween.apply(this, args);
          };
          try {
            const t0 = performance.now();
            const next = warmed.apply(warmed.tr.insertText("b", pos));
            return { next, elapsed: performance.now() - t0, topDocCalls };
          } finally {
            docProto.nodesBetween = origNodesBetween;
          }
        };

        // 1 missing highlight (edit inside quoted block at pos 7515), then type at pos 1.
        const oneMissing = base.apply(base.tr.insertText("x", 7515));
        expect(countNulls(oneMissing)).toBe(1);
        const res1 = measureKeystroke(oneMissing, 1);
        expect(countNulls(res1.next)).toBe(1);
        expect(res1.topDocCalls).toBeLessThanOrEqual(10);
        expect(res1.elapsed).toBeLessThan(100);

        // 2 missing highlights (also edit at pos 3765), then type at pos 1.
        const twoMissing = oneMissing.apply(oneMissing.tr.insertText("x", 3765));
        expect(countNulls(twoMissing)).toBe(2);
        const res2 = measureKeystroke(twoMissing, 1);
        expect(countNulls(res2.next)).toBe(2);
        expect(res2.topDocCalls).toBeLessThanOrEqual(12);
        expect(res2.elapsed).toBeLessThan(100);

        // Editing block 0 so it no longer contains "word" (pos 2) must not expand into neighbor block 1
        // for single-block missing quotes, avoiding any full-doc canonical index scan.
        const resNoMatch = measureKeystroke(twoMissing, 2);
        expect(countNulls(resNoMatch.next)).toBe(2);
        expect(resNoMatch.topDocCalls).toBeLessThanOrEqual(4);
        expect(resNoMatch.elapsed).toBeLessThan(100);

        // Continued typing inside the broken quote at pos 7515 also avoids full-doc scans.
        const resInside = measureKeystroke(oneMissing, 7515);
        expect(countNulls(resInside.next)).toBe(1);
        expect(resInside.topDocCalls).toBeLessThanOrEqual(4);
        expect(resInside.elapsed).toBeLessThan(100);
      });
    } finally {
      await ed.destroy();
      host.remove();
    }
  });
});

describe("rich blocks: shiki code blocks, callouts, toggles, checkboxes, and categorized / menu", () => {
  test("opening a page with callouts, Shiki code blocks, Mermaid, toggle, and checklist emits zero Yjs updates", async () => {
    const body = [
      "> [!info] Info callout",
      "> Useful details.",
      "",
      "> [!TIP] Tip callout",
      "",
      "> [!WARNING] Watch out",
      "",
      "> [!note] Quiet note",
      "",
      "> Plain quote without marker.",
      "",
      "```ts",
      'const greeting: string = "hello";',
      "```",
      "",
      "```diff",
      "-old line",
      "+new line",
      "```",
      "",
      "```mermaid",
      "graph LR; A-->B",
      "```",
      "",
      "<details><summary>Expandable FAQ</summary>",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "</details>",
      "",
      "The end.",
      "",
    ].join("\n");

    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const ed = await openInteractive(body, { editable: false, doc: mine });
    try {
      await waitFor(() =>
        expect(
          ed.text.querySelector('.wiki-code[data-lang="typescript"]')?.getAttribute("data-highlighted"),
        ).toBe("true"),
      );
      expect(written).toEqual([]);
      expect(ed.text.querySelectorAll("blockquote.wiki-callout")).toHaveLength(4);
      expect(ed.text.querySelector('blockquote.wiki-callout[data-callout="info"]')).not.toBeNull();
      expect(ed.text.querySelector('blockquote.wiki-callout[data-callout="tip"]')).not.toBeNull();
      expect(ed.text.querySelector('blockquote.wiki-callout[data-callout="warning"]')).not.toBeNull();
      expect(ed.text.querySelector('blockquote.wiki-callout[data-callout="note"]')).not.toBeNull();
      // Plain blockquote stays a regular quote, never upgraded to a callout.
      expect(ed.text.querySelectorAll("blockquote:not(.wiki-callout)")).toHaveLength(1);
      expect(ed.text.querySelector(".wiki-diagram")).not.toBeNull();
      expect(ed.text.querySelector('details.wiki-toggle[data-open="true"]')).not.toBeNull();
      expect(ed.text.querySelectorAll("input.wiki-task-checkbox")).toHaveLength(2);
    } finally {
      ed.unmount();
    }
  });

  test("code blocks highlight with CSS variables only, switch language cleanly (including <-> mermaid), copy safely, and keep proposal marks", async () => {
    const body = "```ts\nconst answer: number = 42;\n```\n\nThe end.\n";
    const ed = await openInteractive(body, { editable: false });
    const origClipboard = navigator.clipboard;
    let copiedText = "";
    try {
      const codeEl = ed.text.querySelector<HTMLElement>(".wiki-code");
      expect(codeEl).not.toBeNull();
      await waitFor(() => expect(codeEl?.getAttribute("data-highlighted")).toBe("true"));

      const tokens = [...ed.text.querySelectorAll<HTMLElement>(".wiki-code__token")];
      expect(tokens.length).toBeGreaterThan(2);
      const literal = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch)\(/i;
      for (const token of tokens) {
        if (token.style.color !== "") {
          expect(literal.test(token.style.color)).toBe(false);
          expect(token.style.color.startsWith("var(--wiki-shiki-")).toBe(true);
        }
      }

      // Read-only shows language badge and hides/disables selector.
      const select = ed.text.querySelector<HTMLSelectElement>(".wiki-code__select");
      const badge = ed.text.querySelector<HTMLElement>(".wiki-code__lang");
      expect(select?.hidden).toBe(true);
      expect(select?.disabled).toBe(true);
      expect(badge?.hidden).toBe(false);
      expect(badge?.textContent).toBe("TypeScript");

      // Copy button works in read-only mode and handles clipboard rejection cleanly.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copiedText = text;
          },
        },
      });
      const copyBtn = within(ed.text).getByRole("button", { name: "Copy code" });
      await act(async () => fireEvent.click(copyBtn));
      await waitFor(() => expect(copyBtn.getAttribute("data-copied")).toBe("true"));
      expect(copiedText).toBe("const answer: number = 42;");

      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("denied");
          },
        },
      });
      const origExec = document.execCommand;
      document.execCommand = () => false;
      try {
        await act(async () => fireEvent.click(copyBtn));
        await waitFor(() => expect(copyBtn.getAttribute("data-failed")).toBe("true"));
      } finally {
        document.execCommand = origExec;
      }

      // Switch to edit mode: selector becomes visible and switches language `ts` -> `python` -> `mermaid`.
      await ed.setEditable(true);
      expect(select?.hidden).toBe(false);
      expect(select?.disabled).toBe(false);
      expect(badge?.hidden).toBe(true);

      await act(async () => {
        if (select) fireEvent.change(select, { target: { value: "python" } });
      });
      expect(ed.markdown()).toContain("```python\nconst answer: number = 42;\n```");
      await waitFor(() =>
        expect(
          ed.text.querySelector('.wiki-code[data-lang="python"]')?.getAttribute("data-highlighted"),
        ).toBe("true"),
      );

      await act(async () => {
        if (select) fireEvent.change(select, { target: { value: "mermaid" } });
      });
      expect(ed.markdown()).toContain("```mermaid\n");
      expect(ed.text.querySelectorAll(".wiki-diagram")).toHaveLength(1);
      expect(ed.text.querySelectorAll(".wiki-code")).toHaveLength(0);
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
      ed.unmount();
    }

    // Proposal decoration on a highlighted TypeScript code block stays intact alongside Shiki tokens.
    const propBody = "```ts\nconst answer = 42;\n```\n\nThe end.\n";
    const { mine } = shared(propBody);
    const propEditor = await open(mine, asksOn(propBody, ["const answer = 42;", "const answer = 99;"]));
    await waitFor(() =>
      expect(propEditor.text.querySelector(".wiki-code")?.getAttribute("data-highlighted")).toBe("true"),
    );
    expect(propEditor.struck()).toEqual(["42"]);
  });

  test("callouts preserve wiki_raw in read-only mode, switch types in edit mode, and keep md1 === md2", async () => {
    const body = "> [!INFO] Check the pressure.\n>\n> Second line.\n\n> Regular quote.\n";
    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const ed = await openInteractive(body, { editable: false, doc: mine });
    try {
      const callout = ed.text.querySelector<HTMLElement>("blockquote.wiki-callout");
      expect(callout?.dataset.callout).toBe("info");
      const select = callout?.querySelector<HTMLSelectElement>(".wiki-callout__select");
      const title = callout?.querySelector<HTMLElement>(".wiki-callout__title");
      expect(select?.hidden).toBe(true);
      expect(title?.hidden).toBe(false);
      expect(title?.textContent).toBe("Info");
      expect(written).toEqual([]);

      // Edit mode reveals the compact callout type selector and updates only the wiki_raw atom.
      await ed.setEditable(true);
      expect(select?.hidden).toBe(false);
      expect(title?.hidden).toBe(true);

      await act(async () => {
        if (select) fireEvent.change(select, { target: { value: "warning" } });
      });
      expect(callout?.dataset.callout).toBe("warning");
      const md1 = ed.markdown();
      expect(md1).toBe("> [!warning] Check the pressure.\n>\n> Second line.\n\n> Regular quote.\n");
      expect(serialize(parse(md1))).toBe(md1);

      // Plain blockquote stays untouched.
      expect(ed.text.querySelectorAll("blockquote:not(.wiki-callout)")).toHaveLength(1);
    } finally {
      ed.unmount();
    }
  });

  test("toggle collapses and expands locally via click and keyboard without emitting Yjs updates, and stays inline-editable", async () => {
    const body = "<details><summary>Release steps</summary>\n\nRun checks.\n\n</details>\n";
    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const ed = await openInteractive(body, { editable: false, doc: mine });
    try {
      const details = ed.text.querySelector<HTMLElement>("details.wiki-toggle");
      const trigger = within(ed.text).getByRole("button", { name: "Collapse toggle" });
      expect(details?.dataset.open).toBe("true");
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      // Read-only: click collapses, Enter expands, Space collapses — all with ZERO Yjs writes.
      await act(async () => fireEvent.click(trigger));
      expect(details?.dataset.open).toBe("false");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");

      await act(async () => fireEvent.keyDown(trigger, { key: "Enter" }));
      expect(details?.dataset.open).toBe("true");
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      await act(async () => fireEvent.keyDown(trigger, { key: " " }));
      expect(details?.dataset.open).toBe("false");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(written).toEqual([]);

      // Switch to edit mode: collapsing/expanding still emits zero Yjs updates.
      await ed.setEditable(true);
      await act(async () => fireEvent.click(trigger));
      expect(details?.dataset.open).toBe("true");
      expect(written).toEqual([]);

      // Editing inside toggle_summary and pressing Enter into body works cleanly.
      await ed.selectSubstring("steps");
      await act(async () => {
        const sel = ed.ref.current?.readSelection();
        if (sel) ed.ref.current?.selectRange(sel.to, sel.to);
      });
      await act(async () => {
        ed.ref.current?.insertText(" v2");
      });
      expect(ed.markdown()).toContain("<details><summary>Release steps v2</summary>");
      await act(async () => {
        fireEvent.keyDown(ed.text, { key: "Enter" });
      });
      await act(async () => {
        ed.ref.current?.insertText("New first step.");
      });
      const md1 = ed.markdown();
      expect(md1).toContain("New first step.");
      expect(serialize(parse(md1))).toBe(md1);
    } finally {
      ed.unmount();
    }
  });

  test("GFM checkboxes toggle cleanly in edit mode and are disabled without mutating Y.Doc in read-only mode", async () => {
    const body = "- [ ] First task\n- [x] Second task\n";
    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => written.push(u));
    const ed = await openInteractive(body, { editable: false, doc: mine });
    try {
      const boxes = () => [...ed.text.querySelectorAll<HTMLInputElement>("input.wiki-task-checkbox")];
      expect(boxes()).toHaveLength(2);
      expect(boxes()[0]?.checked).toBe(false);
      expect(boxes()[0]?.disabled).toBe(true);
      expect(boxes()[1]?.checked).toBe(true);
      expect(boxes()[1]?.disabled).toBe(true);

      // Clicking a read-only checkbox emits zero Yjs updates and never mutates the document.
      await act(async () => {
        fireEvent.click(boxes()[0] as HTMLInputElement);
      });
      expect(written).toEqual([]);
      expect(ed.markdown()).toBe(body);

      // Switching to edit mode enables checkboxes and toggling updates Markdown.
      await ed.setEditable(true);
      expect(boxes()[0]?.disabled).toBe(false);
      await act(async () => {
        fireEvent.click(boxes()[0] as HTMLInputElement);
      });
      expect(ed.markdown()).toBe("- [x] First task\n- [x] Second task\n");
      expect(boxes()[0]?.checked).toBe(true);
    } finally {
      ed.unmount();
    }
  });

  test("categorized / menu shows section headings and inserts callouts and toggles from the UI", async () => {
    const ed = await openInteractive("Start.\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      const listbox = within(ed.container).getByRole("listbox", { name: "Turn into" });
      expect(within(listbox).getByText("Text", { selector: ".wiki-menu__group" })).toBeDefined();
      expect(within(listbox).getByText("Lists", { selector: ".wiki-menu__group" })).toBeDefined();
      expect(within(listbox).getByText("Rich blocks", { selector: ".wiki-menu__group" })).toBeDefined();
      expect(within(listbox).getByText("Media & tables", { selector: ".wiki-menu__group" })).toBeDefined();
      expect(within(listbox).getByRole("option", { name: "Image" })).toBeDefined();
      expect(within(listbox).getByRole("option", { name: "Attachment" })).toBeDefined();

      // Insert a Warning callout from the slash menu.
      const warningOpt = within(listbox).getByRole("option", { name: "Warning callout" });
      await act(async () => fireEvent.mouseDown(warningOpt));
      expect(ed.text.querySelector('blockquote.wiki-callout[data-callout="warning"]')).not.toBeNull();
      expect(ed.markdown()).toContain("> [!warning]");

      // Insert a Toggle from the slash menu.
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      const toggleOpt = within(ed.container).getByRole("option", { name: "Toggle" });
      await act(async () => fireEvent.mouseDown(toggleOpt));
      expect(ed.text.querySelector("details.wiki-toggle")).not.toBeNull();
      expect(ed.markdown()).toContain("<details><summary></summary>");
    } finally {
      ed.unmount();
    }
  });

  test("S3: language picker switches typescript -> mermaid -> typescript via UI and hides in read-only mode", async () => {
    const ed = await openInteractive("```ts\ngraph LR; A-->B\n```\n", { editable: true });
    try {
      const codeSelect = within(ed.text).getByRole("combobox", {
        name: "Code language",
      }) as HTMLSelectElement;
      expect(codeSelect.value).toBe("typescript");

      await act(async () => fireEvent.change(codeSelect, { target: { value: "mermaid" } }));
      expect(ed.text.querySelector(".wiki-diagram")).not.toBeNull();
      expect(ed.text.querySelector(".wiki-code")).toBeNull();
      expect(ed.markdown()).toContain("```mermaid\n");

      const mermaidSelect = within(ed.text).getByRole("combobox", {
        name: "Code language",
      }) as HTMLSelectElement;
      expect(mermaidSelect.value).toBe("mermaid");
      expect(mermaidSelect.hidden).toBe(false);

      // Read-only hides and disables the Mermaid language picker.
      await ed.setEditable(false);
      expect(mermaidSelect.hidden).toBe(true);
      expect(mermaidSelect.disabled).toBe(true);

      // Edit mode restores it and lets the user switch back to typescript via UI.
      await ed.setEditable(true);
      expect(mermaidSelect.hidden).toBe(false);
      await act(async () => fireEvent.change(mermaidSelect, { target: { value: "typescript" } }));
      expect(ed.text.querySelector(".wiki-diagram")).toBeNull();
      expect(ed.text.querySelector('.wiki-code[data-lang="typescript"]')).not.toBeNull();
      expect(ed.markdown()).toContain("```typescript\n");
    } finally {
      ed.unmount();
    }
  });

  test("S4: ArrowUp in / menu scrolls the last option into view while keeping focus in the editor", async () => {
    const ed = await openInteractive("Start.\n", { editable: true });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(2, 2);
      });
      await act(async () =>
        fireEvent.click(within(ed.container).getByRole("button", { name: "Add block below" })),
      );
      const listbox = within(ed.container).getByRole("listbox", { name: "Turn into" });
      const options = within(listbox).getAllByRole("option");
      expect(options).toHaveLength(20);

      const scrolled: unknown[] = [];
      const lastOption = options[19] as HTMLElement;
      lastOption.scrollIntoView = ((arg?: unknown) => {
        scrolled.push(arg);
      }) as typeof lastOption.scrollIntoView;

      ed.text.focus();
      await act(async () => fireEvent.keyDown(ed.text, { key: "ArrowUp" }));

      expect(lastOption.getAttribute("aria-selected")).toBe("true");
      expect(scrolled).toEqual([{ block: "nearest" }]);
      expect(document.activeElement).toBe(ed.text);
    } finally {
      ed.unmount();
    }
  });

  test("S1/A1 & S2/A2: /toggle splits lists across synced Y.Docs, preserves toggle bodies, and keeps inline atoms", async () => {
    const { mine, theirs } = shared("- Alpha\n- Beta\n- Gamma\n");
    const ed = await openInteractive("- Alpha\n- Beta\n- Gamma\n", { editable: true, doc: mine });
    try {
      await ed.selectSubstring("Beta");
      await act(async () => {
        const sel = ed.ref.current?.readSelection();
        if (sel) ed.ref.current?.selectRange(sel.to, sel.to);
      });
      await act(async () => {
        ed.ref.current?.insertText(" /toggle");
      });
      const toggleOpt = await within(ed.container).findByRole("option", { name: "Toggle" });
      await act(async () => fireEvent.mouseDown(toggleOpt));

      expect(markdownOf(mine)).toContain("- Alpha");
      expect(markdownOf(mine)).toContain("<details><summary>Beta");
      expect(markdownOf(mine)).toContain("- Gamma");
      expect(markdownOf(theirs)).toBe(markdownOf(mine));
    } finally {
      ed.unmount();
    }

    // Invoking /toggle inside an existing toggle_summary keeps the toggle body intact.
    const existing = "<details><summary>Keep</summary>\n\nBody paragraph.\n\n</details>\n";
    const edToggle = await openInteractive(existing, { editable: true });
    try {
      await edToggle.selectSubstring("Keep");
      await act(async () => {
        const sel = edToggle.ref.current?.readSelection();
        if (sel) edToggle.ref.current?.selectRange(sel.to, sel.to);
      });
      await act(async () => {
        edToggle.ref.current?.insertText(" /toggle");
      });
      const toggleOpt = await within(edToggle.container).findByRole("option", { name: "Toggle" });
      await act(async () => fireEvent.mouseDown(toggleOpt));
      expect(edToggle.markdown()).toContain("Body paragraph.");
    } finally {
      edToggle.unmount();
    }

    // Invoking /toggle on a paragraph with link, mention, tag, and image preserves all of them.
    const atomsBody = "[[Plan]] and @(vanr:person:usr_1) #tag ![pic](https://example.com/p.png)\n";
    const edAtoms = await openInteractive(atomsBody, { editable: true });
    try {
      await edAtoms.selectSubstring("and");
      await act(async () => {
        const sel = edAtoms.ref.current?.readSelection();
        if (sel) edAtoms.ref.current?.selectRange(sel.to, sel.to);
      });
      await act(async () => {
        edAtoms.ref.current?.insertText(" /toggle");
      });
      const toggleOpt = await within(edAtoms.container).findByRole("option", { name: "Toggle" });
      await act(async () => fireEvent.mouseDown(toggleOpt));
      const md = edAtoms.markdown();
      expect(md).toContain("[[Plan]]");
      expect(md).toContain("@(vanr:person:usr_1)");
      expect(md).toContain("#tag");
      expect(md).toContain("![pic](https://example.com/p.png)");
      expect(serialize(parse(md))).toBe(md);
    } finally {
      edAtoms.unmount();
    }
  });

  test("S2/A2: /toggle and turnBlockInto preserve image and link multiline/escaped titles across both synced Y.Docs", async () => {
    const extractFirstImage = (summaryMarkdown: string) => {
      const images: { alt: string; src: string; title: string }[] = [];
      parse(`${summaryMarkdown}\n`).descendants((node) => {
        if (node.type.name === "image") {
          images.push({
            alt: String(node.attrs.alt ?? ""),
            src: String(node.attrs.src ?? ""),
            title: String(node.attrs.title ?? ""),
          });
        }
      });
      return images[0] ?? null;
    };

    const extractFirstLink = (summaryMarkdown: string) => {
      const links: { text: string; href: string; title: string }[] = [];
      parse(`${summaryMarkdown}\n`).descendants((node) => {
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
      return links[0] ?? null;
    };

    const cases = [
      {
        kind: "image" as const,
        body: 'See [[Guide]] ![chart](<https://example.com/report Q1.png> "Trend for Q1") $x^2$\n',
        expected: { alt: "chart", src: "https://example.com/report Q1.png", title: "Trend for Q1" },
        hasGuideAndMath: true,
      },
      {
        kind: "image" as const,
        body: '![chart](https://example.com/chart.png "Trend for Q1")\n',
        expected: { alt: "chart", src: "https://example.com/chart.png", title: "Trend for Q1" },
        hasGuideAndMath: false,
      },
      {
        kind: "image" as const,
        body: '![chart](https://example.com/chart.png "Trend for\nQ1")\n',
        expected: { alt: "chart", src: "https://example.com/chart.png", title: "Trend for\nQ1" },
        hasGuideAndMath: false,
      },
      {
        kind: "image" as const,
        body: '![chart](https://example.com/chart.png "R&D &amp;amp; &amp;#10;\nQ1")\n',
        expected: { alt: "chart", src: "https://example.com/chart.png", title: "R&D &amp; &#10;\nQ1" },
        hasGuideAndMath: false,
      },
      {
        kind: "link" as const,
        body: '[report](https://example.com/report "Trend for\nQ1")\n',
        expected: { text: "report", href: "https://example.com/report", title: "Trend for\nQ1" },
        hasGuideAndMath: false,
      },
      {
        kind: "link" as const,
        body: '[report](https://example.com/report "R&D &amp;amp; &amp;#10;\nQ1")\n',
        expected: { text: "report", href: "https://example.com/report", title: "R&D &amp; &#10;\nQ1" },
        hasGuideAndMath: false,
      },
    ];

    for (const testCase of cases) {
      const { body, hasGuideAndMath } = testCase;

      const assertSummary = (summaryText: string) => {
        if (testCase.kind === "image") {
          expect(extractFirstImage(summaryText)).toEqual(testCase.expected);
        } else {
          expect(extractFirstLink(summaryText)).toEqual(testCase.expected);
        }
        if (hasGuideAndMath) {
          expect(summaryText).toContain("[[Guide]]");
          expect(summaryText).toContain("$x^2$");
        }
      };

      // 1) Via typing `/toggle` at the start of the line and pressing Enter across synced Y.Docs.
      const { mine, theirs } = shared(body);
      const ed = await openInteractive(body, { editable: true, doc: mine });
      try {
        await act(async () => {
          ed.ref.current?.selectRange(1, 1);
        });
        await act(async () => {
          ed.ref.current?.insertText("/toggle");
        });
        await within(ed.container).findByRole("option", { name: "Toggle" });
        await act(async () => {
          fireEvent.keyDown(ed.text, { key: "Enter" });
        });

        const mineMd = markdownOf(mine);
        const theirsMd = markdownOf(theirs);
        expect(theirsMd).toBe(mineMd);
        expect(serialize(parse(mineMd))).toBe(mineMd);

        for (const peerDoc of [mine, theirs]) {
          const pmDoc = yXmlFragmentToProseMirrorRootNode(textOf(peerDoc), parse("").type.schema);
          pmDoc.check();
          expect(pmDoc.firstChild?.childCount).toBe(1);
          const summary = pmDoc.firstChild?.firstChild;
          expect(summary?.type.name).toBe("toggle_summary");
          assertSummary(summary?.textContent ?? "");
        }
      } finally {
        ed.unmount();
      }

      // 2) Via `turnBlockInto(..., "toggle")` directly through BlockMenu across synced Y.Docs.
      const pair = shared(body);
      const edTurn = await openInteractive(body, { editable: true, doc: pair.mine });
      try {
        await act(async () => {
          edTurn.ref.current?.selectRange(1, 1);
        });
        await act(async () =>
          fireEvent.click(within(edTurn.container).getByRole("button", { name: "Block actions" })),
        );
        const menu = within(edTurn.container).getByRole("menu", { name: "Block actions" });
        await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Toggle" })));

        const mineMd = markdownOf(pair.mine);
        const theirsMd = markdownOf(pair.theirs);
        expect(theirsMd).toBe(mineMd);
        expect(serialize(parse(mineMd))).toBe(mineMd);

        for (const peerDoc of [pair.mine, pair.theirs]) {
          const pmDoc = yXmlFragmentToProseMirrorRootNode(textOf(peerDoc), parse("").type.schema);
          pmDoc.check();
          expect(pmDoc.firstChild?.childCount).toBe(1);
          const summary = pmDoc.firstChild?.firstChild;
          expect(summary?.type.name).toBe("toggle_summary");
          assertSummary(summary?.textContent ?? "");
        }
      } finally {
        edTurn.unmount();
      }
    }
  });

  test("base embed blocks mount portals with zero Yjs writes, switch languages cleanly, and lock down on 4409", async () => {
    const body = '```base\n{\n  "baseId": "db_0001",\n  "viewId": "bv_0001"\n}\n```\n';
    const { mine } = shared(body);
    const written: Uint8Array[] = [];
    mine.on("update", (update: Uint8Array) => written.push(update));

    const ed = await openInteractive(body, { editable: false, doc: mine });
    try {
      await waitFor(() => expect(ed.text.querySelectorAll(".wiki-base-embed__host")).toHaveLength(1));
      const host = ed.text.querySelector<HTMLElement>(".wiki-base-embed__host");
      expect(host?.textContent).toContain("Base embeds are unavailable outside a workspace.");

      // In read-only mode, language selector and source toggle are hidden and disabled.
      const select = ed.text.querySelector<HTMLSelectElement>(".wiki-base-embed__bar select");
      const sourceBtn = ed.text.querySelector<HTMLButtonElement>(".wiki-base-embed__bar button");
      expect(select?.hidden).toBe(true);
      expect(select?.disabled).toBe(true);
      expect(sourceBtn?.hidden).toBe(true);
      expect(sourceBtn?.disabled).toBe(true);
      expect(written).toHaveLength(0);

      // Entering edit mode exposes controls without writing to Yjs.
      await ed.setEditable(true);
      expect(select?.hidden).toBe(false);
      expect(select?.disabled).toBe(false);
      expect(select?.value).toBe("base");
      expect(sourceBtn?.hidden).toBe(false);
      expect(sourceBtn?.disabled).toBe(false);
      expect(written).toHaveLength(0);

      // Toggling source visibility is local UI state and emits zero Yjs updates.
      await act(async () => fireEvent.click(sourceBtn as HTMLButtonElement));
      expect(ed.text.querySelector<HTMLElement>(".wiki-base-embed")?.dataset.source).toBe("open");
      expect(written).toHaveLength(0);

      // Simulate 4409 lock (editable drops to false): controls hide, source collapses, stale events write nothing.
      await ed.setEditable(false);
      expect(ed.text.querySelector<HTMLElement>(".wiki-base-embed")?.dataset.source).toBe("closed");
      expect(select?.hidden).toBe(true);
      expect(select?.disabled).toBe(true);
      await act(async () => {
        if (select) fireEvent.change(select, { target: { value: "typescript" } });
      });
      expect(written).toHaveLength(0);
      expect(markdownOf(mine)).toBe(body);

      // Back in edit mode, switching language `base` -> `typescript` unmounts the portal cleanly.
      await ed.setEditable(true);
      await act(async () => {
        if (select) fireEvent.change(select, { target: { value: "typescript" } });
      });
      expect(ed.text.querySelectorAll(".wiki-base-embed")).toHaveLength(0);
      expect(ed.text.querySelectorAll(".wiki-code")).toHaveLength(1);
      expect(ed.markdown()).toContain("```typescript\n");

      // Switching `typescript` -> `base` remounts the base embed portal.
      const codeSelect = within(ed.text).getByRole("combobox", {
        name: "Code language",
      }) as HTMLSelectElement;
      await act(async () => fireEvent.change(codeSelect, { target: { value: "base" } }));
      await waitFor(() => expect(ed.text.querySelectorAll(".wiki-base-embed__host")).toHaveLength(1));
      expect(ed.markdown()).toContain("```base\n");
    } finally {
      ed.unmount();
    }
  });
});

describe("@ mentions, [[ links, batch resolution and hover preview (PR 9b)", () => {
  const SAMPLE_PAGES: LinkCandidate[] = [
    {
      id: "pg_root",
      slug: "handbook",
      title: "Handbook",
      folder: "",
      altTitles: [],
      parentId: null,
      icon: "📘",
      excerpt: "Company handbook overview.",
    },
    {
      id: "pg_notes_a",
      slug: "notes-ops",
      title: "Notes",
      folder: "Ops",
      altTitles: [],
      parentId: "pg_root",
      icon: "📝",
      excerpt: "Operations [[Handbook]] notes.",
    },
    {
      id: "pg_notes_b",
      slug: "notes-eng",
      title: "Notes",
      folder: "Eng",
      altTitles: [],
      parentId: "pg_root",
      excerpt: "Engineering notes.",
    },
  ];

  async function openMentionEditor(
    body: string,
    opts: {
      editable?: boolean;
      pages?: readonly LinkCandidate[];
      searchMentions?: (q: string) => Promise<readonly WikiMentionCandidate[]>;
      resolveMentions?: (refs: readonly WikiMentionRef[]) => Promise<readonly WikiResolvedMention[]>;
      openAddress?: (href: string) => void;
      onCreateSubpage?: (title: string) => Promise<{ slug: string; title: string } | null>;
      resolve?: (target: string) => { kind: "page"; slug: string } | { kind: "missing" };
      doc?: Y.Doc;
    } = {},
  ) {
    const pair = opts.doc ? { mine: opts.doc, theirs: opts.doc } : shared(body);
    const source = {
      kind: "live" as const,
      live: { doc: pair.mine, provider: { awareness: null } } as unknown as Live,
    };
    const ref = createRef<EditorHandle>();
    const pages = opts.pages ?? SAMPLE_PAGES;
    const editorHooks = {
      ...hooks,
      resolve:
        opts.resolve ??
        ((target: string) => {
          const hit = pages.find(
            (page) => page.slug === target || page.title.toLowerCase() === target.toLowerCase(),
          );
          return hit ? { kind: "page" as const, slug: hit.slug } : { kind: "missing" as const };
        }),
    };
    const tree = (isEditable: boolean) => (
      <LocaleProvider initial="en" store={memoryStore()}>
        <Editor
          ref={ref}
          source={source}
          editable={isEditable}
          label="Text"
          pages={pages}
          hooks={editorHooks}
          searchMentions={opts.searchMentions}
          resolveMentions={opts.resolveMentions}
          openAddress={opts.openAddress}
          onCreateSubpage={opts.onCreateSubpage}
          proposed={none(body)}
          renderChange={() => null}
        />
      </LocaleProvider>
    );
    const view = await act(async () => render(tree(opts.editable ?? true)));
    const text = await within(view.container).findByRole("textbox", { name: "Text" });
    if (body.trim() !== "") {
      await waitFor(() => expect((ref.current?.readMarkdown() ?? "").trim()).not.toBe(""));
    }
    return {
      ...view,
      text,
      ref,
      mine: pair.mine,
      theirs: pair.theirs,
      setEditable: (next: boolean) => act(async () => view.rerender(tree(next))),
    };
  }

  test("@ triggers at start, after space/opening punct, skips code blocks, inlineCode and emails, and inserts opaque wiki_mention", async () => {
    const searchMentions = mock(async (q: string): Promise<WikiMentionCandidate[]> => {
      const items: WikiMentionCandidate[] = [
        {
          kind: "person",
          id: "usr_secret",
          label: "Confidential Person Name",
          subtitle: "@secret",
          href: "/workspace/w/dm/person/usr_secret",
        },
        {
          kind: "page",
          id: "pg_notes_a",
          slug: "notes-ops",
          label: "Notes",
          folder: "Ops",
          icon: "📝",
          href: "/workspace/w/wiki/notes-ops",
        },
      ];
      return items.filter((item) => item.label.toLowerCase().includes(q.toLowerCase()));
    });

    const ed = await openMentionEditor("Hello.\n\n`code`\n\n```\nfence\n```\n", { searchMentions });
    try {
      // Mid-email never triggers `@`.
      await act(async () => {
        ed.ref.current?.selectRange(7, 7);
        ed.ref.current?.insertText(" a@b.com");
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(within(ed.container).queryByRole("listbox", { name: "Mention or link" })).toBeNull();

      // Inside inlineCode never triggers `@`.
      await act(async () => {
        // Position inside `code`
        ed.ref.current?.selectRange(19, 19);
        ed.ref.current?.insertText(" @ana");
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(within(ed.container).queryByRole("listbox", { name: "Mention or link" })).toBeNull();

      // Inside code block never triggers `@`.
      const mdBeforeFence = ed.ref.current?.readMarkdown() ?? "";
      expect(mdBeforeFence).toContain("fence");
      await act(async () => {
        ed.ref.current?.selectRange(32, 32);
        ed.ref.current?.insertText(" @ana");
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(within(ed.container).queryByRole("listbox", { name: "Mention or link" })).toBeNull();

      // After opening parenthesis `(` in normal text triggers `@` and inserts opaque entity mention.
      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
        ed.ref.current?.insertText("(@conf");
      });
      const option = await within(ed.container).findByRole("option", { name: /Confidential Person Name/ });
      expect(option).toBeDefined();
      await act(async () => {
        fireEvent.keyDown(ed.text, { key: "Enter" });
      });

      const savedMd = markdownOf(ed.mine);
      expect(savedMd).toContain("(@(vanr:person:usr_secret)");
      // Sensitive entity label is NEVER persisted in Markdown.
      expect(savedMd).not.toContain("Confidential Person Name");
    } finally {
      ed.unmount();
    }
  });

  test("sequenced @ search ignores late-arriving older responses and closes cleanly on read-only lock", async () => {
    const resolvers: Array<(items: WikiMentionCandidate[]) => void> = [];
    const searchMentions = mock(
      (_q: string) =>
        new Promise<WikiMentionCandidate[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const ed = await openMentionEditor("Start\n", { searchMentions });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(6, 6);
        ed.ref.current?.insertText(" @a");
      });
      await waitFor(() => expect(searchMentions).toHaveBeenCalledTimes(1));

      await act(async () => {
        ed.ref.current?.insertText("b");
      });
      await waitFor(() => expect(searchMentions).toHaveBeenCalledTimes(2));

      // Resolve the NEWER query first, then the OLDER query late.
      await act(async () => {
        resolvers[1]?.([
          {
            kind: "agent",
            id: "agt_new",
            label: "Fresh Agent",
            subtitle: "@fresh",
            href: "/workspace/w/agents/agt_new",
          },
        ]);
      });
      expect(await within(ed.container).findByRole("option", { name: /Fresh Agent/ })).toBeDefined();

      await act(async () => {
        resolvers[0]?.([
          {
            kind: "agent",
            id: "agt_old",
            label: "Stale Agent",
            subtitle: "@stale",
            href: "/workspace/w/agents/agt_old",
          },
        ]);
      });
      expect(within(ed.container).queryByRole("option", { name: /Stale Agent/ })).toBeNull();
      expect(within(ed.container).getByRole("option", { name: /Fresh Agent/ })).toBeDefined();

      // Transitioning to read-only (e.g. lock 4409) immediately closes the menu without Yjs updates.
      const writes: Uint8Array[] = [];
      ed.mine.on("update", (u: Uint8Array) => writes.push(u));
      await ed.setEditable(false);
      expect(within(ed.container).queryByRole("listbox", { name: "Mention or link" })).toBeNull();
      expect(writes).toEqual([]);
    } finally {
      ed.unmount();
    }
  });

  test("[[ disambiguates duplicate titles as [[slug|Title]] and subpage creation guards lock/double-click", async () => {
    let finishCreate: ((page: { slug: string; title: string } | null) => void) | null = null;
    const onCreateSubpage = mock(
      (_title: string) =>
        new Promise<{ slug: string; title: string } | null>((resolve) => {
          finishCreate = resolve;
        }),
    );

    const ed = await openMentionEditor("See \n", { onCreateSubpage });
    try {
      // Duplicate title "Notes" inserts [[notes-ops|Notes]].
      await act(async () => {
        ed.ref.current?.selectRange(5, 5);
        ed.ref.current?.insertText("[[Notes");
      });
      const listbox = await within(ed.container).findByRole("listbox", { name: "Link to a page" });
      const opsOption = within(listbox).getByRole("option", { name: /Ops/ });
      await act(async () => {
        fireEvent.mouseDown(opsOption);
      });
      expect(markdownOf(ed.mine)).toContain("[[notes-ops|Notes]]");

      // Create subpage via `[[Brand New`, then lock editor before creation completes -> zero Yjs writes after lock.
      await act(async () => {
        ed.ref.current?.insertText(" [[Brand New");
      });
      const createOpt = await within(ed.container).findByRole("option", {
        name: "Create subpage “Brand New”",
      });
      await act(async () => {
        fireEvent.mouseDown(createOpt);
      });
      expect(onCreateSubpage).toHaveBeenCalledTimes(1);
      expect(onCreateSubpage).toHaveBeenCalledWith("Brand New");

      await ed.setEditable(false);
      const writesAfterLock: Uint8Array[] = [];
      ed.mine.on("update", (u: Uint8Array) => writesAfterLock.push(u));
      await act(async () => {
        finishCreate?.({ slug: "brand-new", title: "Brand New" });
      });
      expect(writesAfterLock).toEqual([]);
      expect(markdownOf(ed.mine)).not.toContain("[[Brand New]]");
    } finally {
      ed.unmount();
    }
  });

  test("batch resolves wiki_mention chips (chunked <=200, remote Yjs updates, redacted fallback, zero Yjs updates)", async () => {
    const batches: WikiMentionRef[][] = [];
    const resolveMentions = mock(async (refs: readonly WikiMentionRef[]): Promise<WikiResolvedMention[]> => {
      batches.push([...refs]);
      return refs.map((ref) => {
        if (ref.id === "usr_ana") {
          return {
            kind: ref.kind,
            id: ref.id,
            accessible: true,
            label: "Ana Costa",
            subtitle: "@ana",
            href: "/workspace/w/dm/person/usr_ana",
          };
        }
        if (ref.id === "agt_live") {
          return {
            kind: ref.kind,
            id: ref.id,
            accessible: true,
            label: "Scout",
            subtitle: "@scout",
            href: "/workspace/w/agents/agt_live",
          };
        }
        return {
          kind: ref.kind,
          id: ref.id,
          accessible: false,
          label: null,
          subtitle: null,
          href: null,
        };
      });
    });
    const openAddress = mock(() => {});

    // 205 unique refs + duplicates to prove deduplication and <=200 chunking.
    const extraRefs = Array.from({ length: 204 }, (_, i) => `@(vanr:issue:iss_${i})`).join(" ");
    const body = `Ping @(vanr:person:usr_ana) again @(vanr:person:usr_ana) and @(vanr:sector:sec_hidden) ${extraRefs}\n`;
    const { mine, theirs } = shared(body);
    const writes: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== "wire") writes.push(u);
    });

    const ed = await openMentionEditor(body, {
      doc: mine,
      resolveMentions,
      openAddress,
    });
    try {
      await waitFor(() => expect(batches.length).toBe(2));
      expect(batches[0]?.length).toBe(200);
      expect(batches[1]?.length).toBe(6);

      const chipLinks = await within(ed.text).findAllByRole("link", { name: "@Ana Costa" });
      expect(chipLinks).toHaveLength(2);
      const chipLink = chipLinks[0];
      expect(chipLink?.getAttribute("href")).toBe("/workspace/w/dm/person/usr_ana");

      // Redacted mention renders neutral span without link or leaked id/title.
      const redacted = ed.text.querySelector('[data-mention-id="sec_hidden"] [data-restricted="true"]');
      expect(redacted?.textContent).toBe("Restricted item");
      expect(redacted?.tagName).toBe("SPAN");

      // Clicking a resolved chip navigates and emits zero Yjs updates.
      if (chipLink) fireEvent.click(chipLink);
      expect(openAddress).toHaveBeenCalledWith("/workspace/w/dm/person/usr_ana");
      expect(writes).toEqual([]);

      // Remote Yjs edit introducing a new wiki_mention triggers incremental resolution with zero local Yjs updates.
      await act(async () => {
        prosemirrorToYXmlFragment(parse("Remote @(vanr:agent:agt_live).\n"), textOf(theirs));
      });
      expect(await within(ed.text).findByRole("link", { name: "@Scout" })).toBeDefined();
      expect(batches.at(-1)).toEqual([{ kind: "agent", id: "agt_live" }]);
      expect(writes).toEqual([]);
    } finally {
      ed.unmount();
    }
  });

  test("hovering or focusing a resolved wiki_link shows LinkPreview from cache with zero Yjs updates", async () => {
    const body = "Read [[notes-ops|Notes]] carefully.\n";
    const { mine } = shared(body);
    const writes: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => writes.push(u));

    const ed = await openMentionEditor(body, { doc: mine, editable: false });
    try {
      const link = await within(ed.text).findByRole("link", { name: "Notes" });
      fireEvent.mouseEnter(link);
      const preview = await within(ed.container).findByRole("tooltip", { name: "Page preview" });
      expect(within(preview).getByText("Handbook")).toBeDefined();
      expect(within(preview).getByText("Operations Handbook notes.")).toBeDefined();

      fireEvent.mouseLeave(link);
      expect(within(ed.container).queryByRole("tooltip", { name: "Page preview" })).toBeNull();

      // Keyboard focus opens preview and Escape dismisses it.
      fireEvent.focus(link);
      expect(await within(ed.container).findByRole("tooltip", { name: "Page preview" })).toBeDefined();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(within(ed.container).queryByRole("tooltip", { name: "Page preview" })).toBeNull();

      expect(writes).toEqual([]);
    } finally {
      ed.unmount();
    }
  });

  test("S1/A4: Enter during @ debounce or pending search never inserts stale items or prematurely creates a subpage", async () => {
    const pending = new Map<string, Array<(items: WikiMentionCandidate[]) => void>>();
    const searchMentions = mock(
      (q: string) =>
        new Promise<WikiMentionCandidate[]>((resolve) => {
          const list = pending.get(q) ?? [];
          list.push(resolve);
          pending.set(q, list);
        }),
    );
    const onCreateSubpage = mock(async (title: string) => ({ slug: title.toLowerCase(), title }));

    const ed = await openMentionEditor("Hello \n", { searchMentions, onCreateSubpage });
    try {
      // 1) Type `@a` and resolve with Ana.
      await act(async () => {
        ed.ref.current?.selectRange(7, 7);
        ed.ref.current?.insertText("@a");
      });
      await waitFor(() => expect(pending.get("a")?.length).toBe(1));
      await act(async () => {
        pending.get("a")?.[0]?.([
          {
            kind: "person",
            id: "usr_ana",
            label: "Ana",
            subtitle: "@ana",
            href: "/workspace/w/dm/person/usr_ana",
          },
        ]);
      });
      expect(await within(ed.container).findByRole("option", { name: /Ana/ })).toBeDefined();

      // 2) Type `l` (`@al`) and immediately press Enter while debouncing/pending -> must NOT insert Ana or create subpage.
      await act(async () => {
        ed.ref.current?.insertText("l");
        fireEvent.keyDown(ed.text, { key: "Enter" });
      });
      expect(markdownOf(ed.mine)).not.toContain("@(vanr:person:usr_ana)");
      expect(onCreateSubpage).not.toHaveBeenCalled();

      // Even after the debounce fires and `searchMentions("al")` is still in flight, Enter must NOT select or create.
      await waitFor(() => expect(pending.get("al")?.length).toBe(1));
      expect(within(ed.container).queryByRole("option", { name: /Create subpage/ })).toBeNull();
      await act(async () => {
        fireEvent.keyDown(ed.text, { key: "Enter" });
      });
      expect(markdownOf(ed.mine)).not.toContain("@(vanr:person:usr_ana)");
      expect(onCreateSubpage).not.toHaveBeenCalled();

      // Once `al` resolves with Alan, Enter inserts Alan cleanly.
      await act(async () => {
        pending.get("al")?.[0]?.([
          {
            kind: "person",
            id: "usr_alan",
            label: "Alan",
            subtitle: "@alan",
            href: "/workspace/w/dm/person/usr_alan",
          },
        ]);
      });
      expect(await within(ed.container).findByRole("option", { name: /Alan/ })).toBeDefined();
      await act(async () => {
        fireEvent.keyDown(ed.text, { key: "Enter" });
      });
      expect(markdownOf(ed.mine)).toContain("@(vanr:person:usr_alan)");
      expect(onCreateSubpage).not.toHaveBeenCalled();
    } finally {
      ed.unmount();
    }
  });

  test("S2: remote Y.Doc edits shifting or overwriting the trigger during async createSubpage replace only the tracked span or cancel", async () => {
    let resolveFirst: ((page: { slug: string; title: string } | null) => void) | null = null;
    const onCreateSubpage = mock(
      (_title: string) =>
        new Promise<{ slug: string; title: string } | null>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const searchMentions = mock(async () => []);

    // Case 1: remote peer prepends "B. @Child care. " -> tracked span shifts and replaces only original A. @Child.
    const edShift = await openMentionEditor("A.\n", { searchMentions, onCreateSubpage });
    try {
      await act(async () => {
        edShift.ref.current?.selectRange(3, 3);
        edShift.ref.current?.insertText(" @Child");
      });
      const createOpt = await within(edShift.container).findByRole("option", {
        name: "Create subpage “Child”",
      });
      await act(async () => {
        fireEvent.mouseDown(createOpt);
      });
      expect(onCreateSubpage).toHaveBeenCalledTimes(1);

      // Remote peer inserts "B. @Child care. " at the start of paragraph 0 via synced `theirs` Y.Doc.
      await act(async () => {
        typeAtBlock(edShift.theirs, 0, "B. @Child care. ");
      });
      expect(markdownOf(edShift.mine)).toContain("B. @Child care. A. @Child");

      await act(async () => {
        resolveFirst?.({ slug: "child", title: "Child" });
      });
      await waitFor(() => expect(markdownOf(edShift.mine)).toContain("B. @Child care. A. [[Child]]"));
      expect(markdownOf(edShift.theirs)).toBe(markdownOf(edShift.mine));
    } finally {
      edShift.unmount();
    }

    // Case 2: remote peer overwrites the trigger span -> insertion is cancelled with zero local Yjs writes.
    let resolveSecond: ((page: { slug: string; title: string } | null) => void) | null = null;
    const onCreateSecond = mock(
      (_title: string) =>
        new Promise<{ slug: string; title: string } | null>((resolve) => {
          resolveSecond = resolve;
        }),
    );
    const edCancel = await openMentionEditor("A.\n", {
      searchMentions,
      onCreateSubpage: onCreateSecond,
    });
    try {
      await act(async () => {
        edCancel.ref.current?.selectRange(3, 3);
        edCancel.ref.current?.insertText(" @Child");
      });
      const createOpt = await within(edCancel.container).findByRole("option", {
        name: "Create subpage “Child”",
      });
      await act(async () => {
        fireEvent.mouseDown(createOpt);
      });

      // Remote peer deletes/overwrites the paragraph containing @Child.
      await act(async () => {
        typeAtBlock(edCancel.theirs, 0, "Rewritten remotely.", true);
      });
      const localWrites: Uint8Array[] = [];
      edCancel.mine.on("update", (u: Uint8Array, origin: unknown) => {
        if (origin !== "wire") localWrites.push(u);
      });

      await act(async () => {
        resolveSecond?.({ slug: "child", title: "Child" });
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(localWrites).toEqual([]);
      expect(markdownOf(edCancel.mine).trim()).toBe("Rewritten remotely.");
    } finally {
      edCancel.unmount();
    }
  });

  test("S3: typing plain text directly after `@foo` inlineCode does not trigger the @ menu", async () => {
    const searchMentions = mock(
      async (): Promise<WikiMentionCandidate[]> => [
        {
          kind: "person",
          id: "usr_foo",
          label: "FooBar",
          subtitle: "@foo",
          href: "/workspace/w/dm/person/usr_foo",
        },
      ],
    );
    const ed = await openMentionEditor("`@foo` tail\n", { searchMentions });
    try {
      // Place cursor right after `@foo` (outside inlineCode, before " tail") and type "bar".
      await act(async () => {
        ed.ref.current?.selectRange(6, 6);
        ed.ref.current?.insertText("bar");
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(within(ed.container).queryByRole("listbox", { name: "Mention or link" })).toBeNull();
      expect(searchMentions).not.toHaveBeenCalled();
    } finally {
      ed.unmount();
    }
  });

  test("S4: exiting and re-entering edit mode while createSubpage is in flight cancels stale link insertion", async () => {
    let finishCreate: ((page: { slug: string; title: string } | null) => void) | null = null;
    const onCreateSubpage = mock(
      (_title: string) =>
        new Promise<{ slug: string; title: string } | null>((resolve) => {
          finishCreate = resolve;
        }),
    );

    const ed = await openMentionEditor("See \n", { onCreateSubpage });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(5, 5);
        ed.ref.current?.insertText("[[Later");
      });
      const createOpt = await within(ed.container).findByRole("option", {
        name: "Create subpage “Later”",
      });
      await act(async () => {
        fireEvent.mouseDown(createOpt);
      });
      expect(onCreateSubpage).toHaveBeenCalledTimes(1);

      // Exit editing, then re-enter editing before the create request finishes.
      await ed.setEditable(false);
      await ed.setEditable(true);

      const writes: Uint8Array[] = [];
      ed.mine.on("update", (u: Uint8Array) => writes.push(u));
      await act(async () => {
        finishCreate?.({ slug: "later", title: "Later" });
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(writes).toEqual([]);
      expect(markdownOf(ed.mine)).not.toContain("[[Later]]");
    } finally {
      ed.unmount();
    }
  });

  test("A2: selecting an entity from @ always resolves through POST /wiki/mentions/resolve instead of trusting search", async () => {
    const searchMentions = mock(
      async (): Promise<WikiMentionCandidate[]> => [
        {
          kind: "person",
          id: "usr_revoked",
          label: "Revoked Name",
          subtitle: "@revoked",
          href: "/workspace/w/dm/person/usr_revoked",
        },
      ],
    );
    // Server ACL omits / denies usr_revoked on resolve.
    const resolveMentions = mock(async (): Promise<WikiResolvedMention[]> => []);

    const ed = await openMentionEditor("Ask \n", { searchMentions, resolveMentions });
    try {
      await act(async () => {
        ed.ref.current?.selectRange(5, 5);
        ed.ref.current?.insertText("@Revoked");
      });
      const opt = await within(ed.container).findByRole("option", { name: /Revoked Name/ });
      await act(async () => {
        fireEvent.mouseDown(opt);
      });

      await waitFor(() =>
        expect(resolveMentions).toHaveBeenCalledWith([{ kind: "person", id: "usr_revoked" }]),
      );
      const chip = ed.text.querySelector('[data-mention-id="usr_revoked"] [data-restricted="true"]');
      expect(chip?.textContent).toBe("Restricted item");
      expect(within(ed.text).queryByRole("link", { name: /Revoked Name/ })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("A3: removing the last occurrence of a mention evicts its cache so re-inserting re-checks ACL", async () => {
    let allowed = true;
    const resolveMentions = mock(
      async (refs: readonly WikiMentionRef[]): Promise<WikiResolvedMention[]> =>
        refs.map((ref) =>
          allowed
            ? {
                kind: ref.kind,
                id: ref.id,
                accessible: true,
                label: "Alice",
                subtitle: "@alice",
                href: "/workspace/w/dm/person/usr_alice",
              }
            : { kind: ref.kind, id: ref.id, accessible: false, label: null, subtitle: null, href: null },
        ),
    );

    const ed = await openMentionEditor("Ping @(vanr:person:usr_alice).\n", { resolveMentions });
    try {
      expect(await within(ed.text).findByRole("link", { name: "@Alice" })).toBeDefined();
      expect(resolveMentions).toHaveBeenCalledTimes(1);

      // Remove the only occurrence of usr_alice from the document.
      await act(async () => {
        ed.ref.current?.setMarkdown("Cleared.\n");
      });
      await waitFor(() => expect(within(ed.text).queryByRole("link", { name: "@Alice" })).toBeNull());

      // Access is revoked, then the same mention ID is re-inserted.
      allowed = false;
      await act(async () => {
        ed.ref.current?.setMarkdown("Again @(vanr:person:usr_alice).\n");
      });
      await waitFor(() => expect(resolveMentions).toHaveBeenCalledTimes(2));
      const redacted = ed.text.querySelector('[data-mention-id="usr_alice"] [data-restricted="true"]');
      expect(redacted?.textContent).toBe("Restricted item");
      expect(within(ed.text).queryByRole("link", { name: "@Alice" })).toBeNull();
    } finally {
      ed.unmount();
    }
  });

  test("S5: network failure in resolveMentions is not cached as ACL restriction and retries on recovery", async () => {
    let fail = true;
    const resolveMentions = mock(async (refs: readonly WikiMentionRef[]): Promise<WikiResolvedMention[]> => {
      if (fail) throw new Error("network down");
      return refs.map((ref) => ({
        kind: ref.kind,
        id: ref.id,
        accessible: true,
        label: "Ana Costa",
        subtitle: "@ana",
        href: "/workspace/w/dm/person/usr_ana",
      }));
    });

    const { mine } = shared("Ping @(vanr:person:usr_ana).\n");
    const writes: Uint8Array[] = [];
    mine.on("update", (u: Uint8Array) => writes.push(u));

    const ed = await openMentionEditor("Ping @(vanr:person:usr_ana).\n", {
      doc: mine,
      resolveMentions,
    });
    try {
      await waitFor(() => expect(resolveMentions).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          ed.text.querySelector('[data-mention-id="usr_ana"] [data-restricted="true"]')?.textContent,
        ).toBe("Restricted item"),
      );

      // Network recovers -> online event retries failed refs without writing to Yjs.
      fail = false;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => expect(resolveMentions).toHaveBeenCalledTimes(2));
      expect(await within(ed.text).findByRole("link", { name: "@Ana Costa" })).toBeDefined();
      expect(writes).toEqual([]);
    } finally {
      ed.unmount();
    }
  });
});
