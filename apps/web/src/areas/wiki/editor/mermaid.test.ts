// What a diagram's text may not do, and how its block shows the drawing, the code and what went wrong.
// The drawing itself needs a browser's layout: e2e/wiki.e2e.ts checks it.
import { afterEach, describe, expect, test } from "bun:test";
import { defaultValueCtx, Editor, editorViewCtx, rootCtx } from "@milkdown/kit/core";
import { waitFor } from "@testing-library/react";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { codeBlocks } from "./code-block.ts";
import { checkedDrawing, type Drawing, diagrams, drawDiagram, loadsOutside } from "./mermaid.ts";

const AT = "https://attacker.example/p";

describe("a diagram that asks for something outside", () => {
  test.each([
    ["an image in a label", `graph LR\n A["<img src='${AT}'>"]`],
    ["an image shape", `graph LR\n A@{ img: "${AT}", label: "x" }`],
    ["an image shape, its key escaped", `graph LR\n A@{ "\\x69mg": "${AT}" }`],
    ["an image shape after a brace in a label", `graph LR\n A@{ label: "}", img: "${AT}" }`],
    ["an image shape over several lines", `graph LR\n A@{\n  label: x\n  img: ${AT}\n }`],
    ["a label whose tag is escaped", `graph LR\n A@{ label: "\\x3cimg src='${AT}'\\x3e" }`],
    ["a participant's icon", `sequenceDiagram\n participant A\n properties A: {"icon": "${AT}"}`],
    ["its icon, escaped", `sequenceDiagram\n participant A\n properties A: {"\\u0069con": "${AT}"}`],
    ["a class with an image", `stateDiagram-v2\n classDef x mask-image:url(${AT})\n a:::x --> b`],
    ["a class with an escaped image", `stateDiagram-v2\n classDef x mask-image:\\75rl(${AT})\n a:::x --> b`],
    ["an image set", `stateDiagram-v2\n classDef x mask-image:image-set("${AT}" 1x)\n a:::x --> b`],
    ["a service's icon text", `architecture-beta\n service db "<img src='${AT}'>"[Db]`],
    ["its icon text, escaped", `architecture-beta\n service db "<vid\\eo post\\er='${AT}'></video>"[Db]`],
    ["a style in its settings", `%%{init: {"themeCSS": ".node{background:url(${AT})}"}}%%\ngraph LR\n A`],
    ["an import in its settings", `%%{init: {"themeCSS": "@import '${AT}';"}}%%\ngraph LR\n A`],
    ["a generic class read as a tag", `classDiagram\n class A~img src='${AT}'~`],
  ])("%s is refused before Mermaid sees it", async (_, source) => {
    expect(await drawDiagram(source)).toEqual({ kind: "outside" });
  });

  test.each([
    "graph LR; A-->B",
    'graph LR\n A["Image of the src<br/>and (its) style"] -->|50%| B',
    'graph LR\n A\n click A href "https://example.com" "Open"',
    "classDiagram\n class Oven {\n  <<interface>>\n  +List~int~ heat\n  +icon() string\n }\n Oven <|-- Grill",
    "sequenceDiagram\n A->>B: See https://example.com\\nthen answer",
    "graph LR\n A:::hot\n classDef hot fill:#f96,stroke:#333",
  ])("a plain one is not: %s", (source) => expect(loadsOutside(source)).toBe(false));
});

describe("what Mermaid made", () => {
  const drawing = (inside: string) =>
    checkedDrawing(`<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`);

  test.each([
    `<image href="${AT}"/>`,
    `<image xlink:href="${AT}"/>`,
    `<use href="${AT}#x"/>`,
    `<foreignObject><img src="${AT}"></foreignObject>`,
    `<rect style="mask-image:u&#114;l(${AT})"/>`,
    `<rect fill="url('${AT}#a')"/>`,
    `<rect style="background:\\75rl(${AT})"/>`,
  ])("is refused when putting it on the page would load something: %s", (inside) => {
    expect(drawing(inside) === null).toBe(true);
  });

  test("is kept with its own marks and its links", () => {
    const inside = `<a href="${AT}"><path marker-end="url(#end)"/></a><use href="#x"/>`;
    expect(drawing(inside)?.querySelector("path")?.getAttribute("marker-end")).toBe("url(#end)");
  });
});

describe("the block of a diagram", () => {
  const text = {
    label: "Diagram",
    showSource: "Show the code",
    hideSource: "Hide the code",
    broken: "Can’t be drawn.",
    outside: "Loads something from outside.",
  };
  let close: (() => Promise<unknown>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function open(language: string, code: string, draw: (source: string) => Promise<Drawing>) {
    const root = document.body.appendChild(document.createElement("div"));
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, `\`\`\`${language}\n${code}\n\`\`\``);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(diagrams(() => text, draw))
      .create();
    close = async () => {
      await editor.destroy();
      root.remove();
    };
    return root;
  }

  test("shows the drawing, with its code behind a button", async () => {
    const asked: string[] = [];
    const root = await open("mermaid", "graph LR; A-->B", async (source) => {
      asked.push(source);
      return { kind: "drawn", svg: document.createElementNS("http://www.w3.org/2000/svg", "svg") };
    });
    await waitFor(() => expect(root.querySelector("[role=img] svg") !== null).toBe(true));
    expect(asked).toEqual(["graph LR; A-->B"]);
    const block = root.querySelector<HTMLElement>(".wiki-diagram");
    const button = root.querySelector("button");
    expect([block?.dataset.source, button?.textContent]).toEqual(["closed", "Show the code"]);
    button?.click();
    expect([block?.dataset.source, button?.textContent]).toEqual(["open", "Hide the code"]);
    expect(button?.getAttribute("aria-expanded")).toBe("true");
  });

  test.each([
    ["broken", "Can’t be drawn."],
    ["outside", "Loads something from outside."],
  ] as const)("a %s one keeps its code in view and says why", async (kind, notice) => {
    const root = await open("mermaid", "graph LR; A--", async () => ({ kind }));
    await waitFor(() => expect(root.querySelector("[role=note]")?.textContent).toBe(notice));
    expect(root.querySelector<HTMLElement>(".wiki-diagram")?.dataset.drawn).toBe("false");
    expect(root.querySelector("pre code")?.textContent).toBe("graph LR; A--");
  });

  test("code in another language is only code", async () => {
    const root = await open("js", "let a;", () => Promise.reject(new Error("not a diagram")));
    expect(root.querySelector("pre")?.dataset.language).toBe("js");
    expect(root.querySelector(".wiki-diagram") === null).toBe(true);
  });

  test("unified codeBlocks dispatcher delegates mermaid, supports custom extensions, and transitions cleanly", async () => {
    const codeText = {
      languageLabel: "Code language",
      plain: "Plain text",
      diff: "Diff",
      mermaid: "Mermaid diagram",
      copy: "Copy",
      copied: "Copied",
      copyFailed: "Couldn't copy",
      copyLabel: "Copy code",
      copiedLabel: "Code copied",
    };
    const root = document.body.appendChild(document.createElement("div"));
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, "```ts\nconst x = 1;\n```\n\n```base\nview: table\n```\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(
        codeBlocks({
          code: () => codeText,
          diagram: () => text,
          drawDiagram: async () => ({
            kind: "drawn",
            svg: document.createElementNS("http://www.w3.org/2000/svg", "svg"),
          }),
          extensions: {
            base: () => {
              const dom = document.createElement("div");
              dom.className = "wiki-base-embed";
              const contentDOM = dom.appendChild(document.createElement("code"));
              return { dom, contentDOM };
            },
          },
        }),
      )
      .create();
    close = async () => {
      await editor.destroy();
      root.remove();
    };

    expect(root.querySelectorAll(".wiki-code")).toHaveLength(1);
    expect(root.querySelectorAll(".wiki-base-embed")).toHaveLength(1);
    expect(root.querySelectorAll(".wiki-diagram")).toHaveLength(0);

    // Transition the first block from `ts` -> `mermaid` -> `python`: no orphan DOM remains.
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { language: "mermaid" }));
    });
    await waitFor(() => expect(root.querySelectorAll(".wiki-diagram [role=img] svg")).toHaveLength(1));
    expect(root.querySelectorAll(".wiki-code")).toHaveLength(0);

    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { language: "python" }));
    });
    expect(root.querySelectorAll(".wiki-diagram")).toHaveLength(0);
    expect(root.querySelectorAll(".wiki-code")).toHaveLength(1);
    expect(root.querySelector<HTMLElement>(".wiki-code")?.dataset.lang).toBe("python");
  });

  test("codeBlocks guards extensions against Object.prototype keys like __proto__ and constructor (A3)", async () => {
    const codeText = {
      languageLabel: "Code language",
      plain: "Plain text",
      diff: "Diff",
      mermaid: "Mermaid diagram",
      copy: "Copy",
      copied: "Copied",
      copyFailed: "Couldn't copy",
      copyLabel: "Copy code",
      copiedLabel: "Code copied",
    };
    const root = document.body.appendChild(document.createElement("div"));
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, "```__proto__\nalpha\n```\n\n```constructor\nbeta\n```\n");
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(
        codeBlocks({
          code: () => codeText,
          diagram: () => text,
        }),
      )
      .create();
    close = async () => {
      await editor.destroy();
      root.remove();
    };

    const blocks = [...root.querySelectorAll<HTMLElement>(".wiki-code")];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.querySelector("code")?.textContent).toBe("alpha");
    expect(blocks[1]?.querySelector("code")?.textContent).toBe("beta");
  });

  test("64 distinct cold-grammar code blocks coalesce into <= 2 refresh transactions, and 0 if removed before resolution (A4/S6)", async () => {
    const codeText = {
      languageLabel: "Code language",
      plain: "Plain text",
      diff: "Diff",
      mermaid: "Mermaid diagram",
      copy: "Copy",
      copied: "Copied",
      copyFailed: "Couldn't copy",
      copyLabel: "Copy code",
      copiedLabel: "Code copied",
    };
    const sixtyFourZig = Array.from(
      { length: 64 },
      (_, i) => `\`\`\`zig\nconst v${i}: usize = ${i};\n\`\`\``,
    ).join("\n\n");
    const root = document.body.appendChild(document.createElement("div"));
    let refreshCount = 0;
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, `${sixtyFourZig}\n`);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(
        codeBlocks({
          code: () => codeText,
          diagram: () => text,
        }),
      )
      .create();
    close = async () => {
      await editor.destroy();
      root.remove();
    };

    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const origDispatch = view.dispatch.bind(view);
      view.dispatch = (tr) => {
        if (!tr.docChanged) refreshCount += 1;
        origDispatch(tr);
      };
    });

    await waitFor(() =>
      expect(root.querySelectorAll('.wiki-code[data-highlighted="true"]')).toHaveLength(64),
    );
    expect(refreshCount).toBeLessThanOrEqual(2);

    // Deterministic check: removing blocks before deferred grammar resolves dispatches 0 refreshes.
    await close();
    close = undefined;

    let resolveGrammar: ((ok: boolean) => void) | undefined;
    const deferred = new Promise<boolean>((resolve) => {
      resolveGrammar = resolve;
    });
    const root2 = document.body.appendChild(document.createElement("div"));
    const sixtyFourElixir = Array.from({ length: 64 }, (_, i) => `\`\`\`elixir\nx_${i} = ${i}\n\`\`\``).join(
      "\n\n",
    );
    let removedRefreshCount = 0;
    const editor2 = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root2);
        ctx.set(defaultValueCtx, `${sixtyFourElixir}\n`);
        configureWikiMarkdown(ctx);
      })
      .use(wikiMarkdownPlugins)
      .use(
        codeBlocks({
          code: () => codeText,
          diagram: () => text,
          loadGrammar: () => deferred,
        }),
      )
      .create();
    close = async () => {
      await editor2.destroy();
      root2.remove();
    };

    editor2.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const origDispatch = view.dispatch.bind(view);
      view.dispatch = (tr) => {
        if (!tr.docChanged) removedRefreshCount += 1;
        origDispatch(tr);
      };
      // Remove all 64 code blocks before the grammar resolves.
      const p = view.state.schema.nodes.paragraph?.create();
      if (p !== undefined) {
        view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, p));
      }
    });

    resolveGrammar?.(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(removedRefreshCount).toBe(0);
  });
});
