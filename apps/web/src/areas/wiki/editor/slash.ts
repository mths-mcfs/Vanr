// The items of the editor's `/` menu: turn the block into a paragraph, a heading, a list, a task, a
// quote, a callout, code, a diagram, a table or a divider. In a table, where none of those fit, they change
// the cursor's row and column: what the table's own controls do for the pointer. The search reads the label
// and keywords in English and Portuguese, without accents.
import { type CmdKey, commandsCtx, editorViewCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import {
  createCodeBlockCommand,
  insertHrCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from "@milkdown/kit/preset/commonmark";
import {
  addColAfterCommand,
  addRowAfterCommand,
  insertTableCommand,
  selectColCommand,
  setAlignCommand,
} from "@milkdown/kit/preset/gfm";
import { TextSelection } from "@milkdown/kit/prose/state";
import { deleteColumn, deleteRow, deleteTable, selectedRect } from "@milkdown/kit/prose/tables";
import { wikiRawNode } from "@vanr/engine/wiki/milkdown";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  BetweenHorizontalStart,
  BetweenVerticalStart,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Info,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Minus,
  Pilcrow,
  Quote,
  Table,
  Trash2,
  Workflow,
} from "lucide-react";

export type SlashId =
  | "text"
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "callout"
  | "code"
  | "diagram"
  | "table"
  | "divider"
  | "rowBelow"
  | "colRight"
  | "alignLeft"
  | "alignCenter"
  | "alignRight"
  | "deleteRow"
  | "deleteCol";

/** Where the cursor is: in a table, its first row can't be deleted, since Markdown has no table without it. */
export type SlashPlace = "text" | "tableHead" | "tableBody";

export type SlashItem = {
  id: SlashId;
  icon: LucideIcon;
  keywords: readonly string[];
  run: (ctx: Ctx) => void;
};

const call = <T>(ctx: Ctx, key: CmdKey<T>, payload?: T) => ctx.get(commandsCtx).call(key, payload);

/** A task: a bulleted item with `checked`, which the Markdown keeps as `[ ]`. */
function taskList(ctx: Ctx) {
  call(ctx, wrapInBulletListCommand.key);
  const view = ctx.get(editorViewCtx);
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === "list_item") {
      view.dispatch(
        view.state.tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, checked: false }),
      );
      return;
    }
  }
}

/** A callout: a quote that starts with `[!note]`. */
function callout(ctx: Ctx) {
  call(ctx, wrapInBlockquoteCommand.key);
  const view = ctx.get(editorViewCtx);
  const { from } = view.state.selection;
  view.dispatch(
    view.state.tr.insert(from, [
      wikiRawNode.type(ctx).create({ raw: "[!note]" }),
      view.state.schema.text(" "),
    ]),
  );
}

/** Aligns the cursor's whole column, as Markdown keeps it, and leaves the cursor where it was. */
const align = (to: "left" | "center" | "right") => (ctx: Ctx) => {
  const view = ctx.get(editorViewCtx);
  const { from } = view.state.selection;
  call(ctx, selectColCommand.key, { index: selectedRect(view.state).left });
  call(ctx, setAlignCommand.key, to);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from)));
};

const TABLE_ITEMS: readonly SlashItem[] = [
  {
    id: "rowBelow",
    icon: BetweenHorizontalStart,
    keywords: ["row", "add", "linha", "adicionar"],
    run: (ctx) => call(ctx, addRowAfterCommand.key),
  },
  {
    id: "colRight",
    icon: BetweenVerticalStart,
    keywords: ["column", "add", "coluna", "adicionar"],
    run: (ctx) => call(ctx, addColAfterCommand.key),
  },
  {
    id: "alignLeft",
    icon: AlignLeft,
    keywords: ["align", "left", "alinhar", "esquerda"],
    run: align("left"),
  },
  {
    id: "alignCenter",
    icon: AlignCenter,
    keywords: ["align", "center", "alinhar", "centralizar"],
    run: align("center"),
  },
  {
    id: "alignRight",
    icon: AlignRight,
    keywords: ["align", "right", "alinhar", "direita"],
    run: align("right"),
  },
  {
    id: "deleteRow",
    icon: Trash2,
    keywords: ["delete", "row", "apagar", "linha"],
    run: (ctx) => {
      const view = ctx.get(editorViewCtx);
      deleteRow(view.state, view.dispatch);
    },
  },
  {
    id: "deleteCol",
    icon: Trash2,
    keywords: ["delete", "column", "apagar", "coluna"],
    run: (ctx) => {
      const view = ctx.get(editorViewCtx);
      // Its only column is the whole table.
      if (!deleteColumn(view.state, view.dispatch)) deleteTable(view.state, view.dispatch);
    },
  },
];

const TEXT_ITEMS: readonly SlashItem[] = [
  {
    id: "text",
    icon: Pilcrow,
    keywords: ["text", "paragraph", "texto", "paragrafo"],
    run: (ctx) => call(ctx, turnIntoTextCommand.key),
  },
  {
    id: "h1",
    icon: Heading1,
    keywords: ["heading", "titulo", "h1"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 1),
  },
  {
    id: "h2",
    icon: Heading2,
    keywords: ["heading", "titulo", "h2"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 2),
  },
  {
    id: "h3",
    icon: Heading3,
    keywords: ["heading", "titulo", "h3"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 3),
  },
  {
    id: "bullet",
    icon: List,
    keywords: ["list", "bullet", "lista"],
    run: (ctx) => call(ctx, wrapInBulletListCommand.key),
  },
  {
    id: "ordered",
    icon: ListOrdered,
    keywords: ["ordered", "numbered", "numerada"],
    run: (ctx) => call(ctx, wrapInOrderedListCommand.key),
  },
  { id: "task", icon: ListChecks, keywords: ["task", "todo", "checkbox", "tarefa"], run: taskList },
  {
    id: "quote",
    icon: Quote,
    keywords: ["quote", "citacao"],
    run: (ctx) => call(ctx, wrapInBlockquoteCommand.key),
  },
  { id: "callout", icon: Info, keywords: ["callout", "note", "aviso", "nota"], run: callout },
  {
    id: "code",
    icon: Code,
    keywords: ["code", "codigo"],
    run: (ctx) => call(ctx, createCodeBlockCommand.key),
  },
  {
    id: "diagram",
    icon: Workflow,
    keywords: ["diagram", "mermaid", "flowchart", "diagrama", "fluxograma"],
    run: (ctx) => call(ctx, createCodeBlockCommand.key, "mermaid"),
  },
  {
    id: "table",
    icon: Table,
    keywords: ["table", "tabela"],
    run: (ctx) => call(ctx, insertTableCommand.key, { row: 3, col: 3 }),
  },
  {
    id: "divider",
    icon: Minus,
    keywords: ["divider", "rule", "divisoria", "linha"],
    run: (ctx) => call(ctx, insertHrCommand.key),
  },
];

export const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

const itemsAt: Record<SlashPlace, readonly SlashItem[]> = {
  text: TEXT_ITEMS,
  tableHead: TABLE_ITEMS.filter((item) => item.id !== "deleteRow"),
  tableBody: TABLE_ITEMS,
};

/** The items for where the cursor is whose label or keywords hold the query. */
export function filterSlash(
  query: string,
  label: (item: SlashItem) => string,
  place: SlashPlace = "text",
): SlashItem[] {
  const wanted = fold(query.trim());
  return itemsAt[place].filter((item) =>
    [label(item), ...item.keywords].some((word) => fold(word).includes(wanted)),
  );
}
