// The items of the editor's `/` menu, grouped by category (basic text, lists, rich blocks,
// tables & diagrams; and table controls when the cursor is inside a table). Search reads the
// localized label, optional description, and English + Portuguese keywords without accents.
import { type CmdKey, commandsCtx, editorViewCtx, parserCtx, serializerCtx } from "@milkdown/kit/core";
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
  AlertTriangle,
  AlignCenter,
  AlignLeft,
  AlignRight,
  BetweenHorizontalStart,
  BetweenVerticalStart,
  ChevronRight,
  Code,
  Database,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Info,
  Lightbulb,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Minus,
  Paperclip,
  Pilcrow,
  Quote,
  Table,
  Trash2,
  Workflow,
} from "lucide-react";
import { resolveBlockTarget, turnBlockInto } from "./blockOps.ts";
import { type CalloutKind, calloutOfBlockquote } from "./callout.ts";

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
  | "calloutTip"
  | "calloutWarning"
  | "calloutNote"
  | "toggle"
  | "code"
  | "image"
  | "attachment"
  | "diagram"
  | "base"
  | "table"
  | "divider"
  | "rowBelow"
  | "colRight"
  | "alignLeft"
  | "alignCenter"
  | "alignRight"
  | "deleteRow"
  | "deleteCol";

export type SlashCategory = "basic" | "lists" | "blocks" | "media" | "table";

export const SLASH_CATEGORIES: readonly SlashCategory[] = ["basic", "lists", "blocks", "media", "table"];

/** Where the cursor is: in a table, its first row can't be deleted, since Markdown has no table without it. */
export type SlashPlace = "text" | "tableHead" | "tableBody";

export type SlashRunActions = {
  pickUpload?: (kind: "image" | "attachment") => void;
};

export type SlashItem = {
  id: SlashId;
  category: SlashCategory;
  icon: LucideIcon;
  keywords: readonly string[];
  run: (ctx: Ctx, actions?: SlashRunActions) => void;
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

/** A callout: a blockquote whose first paragraph starts with `[!<kind>]`. */
const insertCallout = (kind: CalloutKind) => (ctx: Ctx) => {
  const view = ctx.get(editorViewCtx);
  const { $from } = view.state.selection;

  // If already inside a callout blockquote, update its marker in place instead of double-wrapping.
  for (let depth = $from.depth; depth > 0; depth--) {
    const ancestor = $from.node(depth);
    if (ancestor.type.name === "blockquote") {
      const existing = calloutOfBlockquote(ancestor);
      if (existing !== null) {
        const rawPos = $from.before(depth) + existing.rawOffset;
        view.dispatch(view.state.tr.setNodeMarkup(rawPos, undefined, { raw: `[!${kind}]${existing.fold}` }));
        return;
      }
      break;
    }
  }

  call(ctx, wrapInBlockquoteCommand.key);
  const updated = ctx.get(editorViewCtx);
  const sel = updated.state.selection.$from;
  const paraStart = sel.start();
  const tr = updated.state.tr.insert(paraStart, [
    wikiRawNode.type(ctx).create({ raw: `[!${kind}]` }),
    updated.state.schema.text(" "),
  ]);
  // Leave the caret right after `[!kind] ` so the user can type immediately.
  const caret = Math.min(tr.doc.content.size, paraStart + 2);
  updated.dispatch(tr.setSelection(TextSelection.create(tr.doc, caret)));
};

/** A toggle: converts the targeted block via `blockOps` so sibling items and inline atoms survive. */
function insertToggle(ctx: Ctx) {
  const view = ctx.get(editorViewCtx);
  if (!view.editable) return;
  const { $from } = view.state.selection;
  // Never wipe or replace an existing toggle when invoked inside its summary.
  if ($from.parent.type.name === "toggle_summary") return;
  const target = resolveBlockTarget(view.state);
  if (target === null || !target.allowedTurnInto.has("toggle")) return;
  turnBlockInto(view, target.pos, "toggle", undefined, {
    parse: ctx.get(parserCtx),
    serialize: ctx.get(serializerCtx),
  });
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
    category: "table",
    icon: BetweenHorizontalStart,
    keywords: ["row", "add", "linha", "adicionar"],
    run: (ctx) => call(ctx, addRowAfterCommand.key),
  },
  {
    id: "colRight",
    category: "table",
    icon: BetweenVerticalStart,
    keywords: ["column", "add", "coluna", "adicionar"],
    run: (ctx) => call(ctx, addColAfterCommand.key),
  },
  {
    id: "alignLeft",
    category: "table",
    icon: AlignLeft,
    keywords: ["align", "left", "alinhar", "esquerda"],
    run: align("left"),
  },
  {
    id: "alignCenter",
    category: "table",
    icon: AlignCenter,
    keywords: ["align", "center", "alinhar", "centralizar"],
    run: align("center"),
  },
  {
    id: "alignRight",
    category: "table",
    icon: AlignRight,
    keywords: ["align", "right", "alinhar", "direita"],
    run: align("right"),
  },
  {
    id: "deleteRow",
    category: "table",
    icon: Trash2,
    keywords: ["delete", "row", "apagar", "linha"],
    run: (ctx) => {
      const view = ctx.get(editorViewCtx);
      deleteRow(view.state, view.dispatch);
    },
  },
  {
    id: "deleteCol",
    category: "table",
    icon: Trash2,
    keywords: ["delete", "column", "apagar", "coluna"],
    run: (ctx) => {
      const view = ctx.get(editorViewCtx);
      // Its only column is the whole table.
      if (!deleteColumn(view.state, view.dispatch)) deleteTable(view.state, view.dispatch);
    },
  },
];

// Ordered by `SLASH_CATEGORIES` so the flat keyboard-navigation list matches the visual groups.
const TEXT_ITEMS: readonly SlashItem[] = [
  // Basic / Text
  {
    id: "text",
    category: "basic",
    icon: Pilcrow,
    keywords: ["text", "paragraph", "p", "texto", "paragrafo"],
    run: (ctx) => call(ctx, turnIntoTextCommand.key),
  },
  {
    id: "h1",
    category: "basic",
    icon: Heading1,
    keywords: ["heading", "title", "h1", "titulo", "cabecalho"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 1),
  },
  {
    id: "h2",
    category: "basic",
    icon: Heading2,
    keywords: ["heading", "subtitle", "h2", "titulo", "subtitulo"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 2),
  },
  {
    id: "h3",
    category: "basic",
    icon: Heading3,
    keywords: ["heading", "h3", "titulo", "secao"],
    run: (ctx) => call(ctx, wrapInHeadingCommand.key, 3),
  },
  {
    id: "quote",
    category: "basic",
    icon: Quote,
    keywords: ["quote", "blockquote", "citacao"],
    run: (ctx) => call(ctx, wrapInBlockquoteCommand.key),
  },
  {
    id: "divider",
    category: "basic",
    icon: Minus,
    keywords: ["divider", "hr", "rule", "separator", "divisor", "divisoria", "linha"],
    run: (ctx) => call(ctx, insertHrCommand.key),
  },
  // Lists
  {
    id: "bullet",
    category: "lists",
    icon: List,
    keywords: ["list", "bullet", "ul", "lista", "marcadores", "topicos"],
    run: (ctx) => call(ctx, wrapInBulletListCommand.key),
  },
  {
    id: "ordered",
    category: "lists",
    icon: ListOrdered,
    keywords: ["ordered", "numbered", "ol", "lista", "numerada", "numeros"],
    run: (ctx) => call(ctx, wrapInOrderedListCommand.key),
  },
  {
    id: "task",
    category: "lists",
    icon: ListChecks,
    keywords: ["task", "todo", "checkbox", "checklist", "tarefa", "tarefas", "check"],
    run: taskList,
  },
  // Rich blocks (Callouts, Toggle, Code)
  {
    id: "callout",
    category: "blocks",
    icon: Info,
    keywords: ["callout", "info", "information", "informacao", "aviso", "destaque"],
    run: insertCallout("info"),
  },
  {
    id: "calloutTip",
    category: "blocks",
    icon: Lightbulb,
    keywords: ["callout", "tip", "hint", "dica", "sugestao"],
    run: insertCallout("tip"),
  },
  {
    id: "calloutWarning",
    category: "blocks",
    icon: AlertTriangle,
    keywords: ["callout", "warning", "alert", "warn", "alerta", "atencao", "cuidado"],
    run: insertCallout("warning"),
  },
  {
    id: "calloutNote",
    category: "blocks",
    icon: FileText,
    keywords: ["callout", "note", "memo", "nota", "observacao"],
    run: insertCallout("note"),
  },
  {
    id: "toggle",
    category: "blocks",
    icon: ChevronRight,
    keywords: ["toggle", "accordion", "collapsible", "details", "acordeao", "recolhivel", "sanfona"],
    run: insertToggle,
  },
  {
    id: "code",
    category: "blocks",
    icon: Code,
    keywords: ["code", "snippet", "fence", "codigo", "bloco"],
    run: (ctx) => call(ctx, createCodeBlockCommand.key),
  },
  // Media, tables & diagrams
  {
    id: "image",
    category: "media",
    icon: ImageIcon,
    keywords: ["image", "photo", "picture", "img", "imagem", "foto", "figura", "upload"],
    run: (ctx, actions) => {
      const view = ctx.get(editorViewCtx);
      if (!view.editable) return;
      actions?.pickUpload?.("image");
    },
  },
  {
    id: "attachment",
    category: "media",
    icon: Paperclip,
    keywords: ["attachment", "file", "upload", "pdf", "anexo", "arquivo", "enviar"],
    run: (ctx, actions) => {
      const view = ctx.get(editorViewCtx);
      if (!view.editable) return;
      actions?.pickUpload?.("attachment");
    },
  },
  {
    id: "table",
    category: "media",
    icon: Table,
    keywords: ["table", "grid", "tabela", "grade"],
    run: (ctx) => call(ctx, insertTableCommand.key, { row: 3, col: 3 }),
  },
  {
    id: "diagram",
    category: "media",
    icon: Workflow,
    keywords: ["diagram", "mermaid", "flowchart", "chart", "diagrama", "fluxograma", "grafico"],
    run: (ctx) => call(ctx, createCodeBlockCommand.key, "mermaid"),
  },
  {
    id: "base",
    category: "media",
    icon: Database,
    keywords: ["base", "database", "view", "embed", "visao", "incorporar", "banco", "dados"],
    run: (ctx) => call(ctx, createCodeBlockCommand.key, "base"),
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

/** The items for where the cursor is whose label, optional description, or keywords hold the query. */
export function filterSlash(
  query: string,
  label: (item: SlashItem) => string,
  place: SlashPlace = "text",
  description?: (item: SlashItem) => string,
): SlashItem[] {
  const wanted = fold(query.trim());
  if (wanted === "") return [...itemsAt[place]];
  return itemsAt[place].filter((item) =>
    [label(item), ...(description ? [description(item)] : []), ...item.keywords].some((word) =>
      fold(word).includes(wanted),
    ),
  );
}
