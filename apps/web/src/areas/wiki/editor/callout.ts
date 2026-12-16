// Styled callouts on top of standard Markdown blockquotes (`> [!info]`, `> [!tip]`, `> [!warning]`,
// `> [!note]`). Detection is purely visual on the NodeView: the `wiki_raw("[!kind]")` atom stays
// untouched in the ProseMirror document so opening a page emits zero Yjs updates and Markdown
// round-trips identically. Ordinary blockquotes render as plain quotes.
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { blockquoteSchema } from "@milkdown/kit/preset/commonmark";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import type { EditorView, NodeView } from "@milkdown/kit/prose/view";
import { $prose, $view } from "@milkdown/kit/utils";

const SVG_NS = "http://www.w3.org/2000/svg";

export type CalloutKind = "info" | "tip" | "warning" | "note";

export const CALLOUT_KINDS: readonly CalloutKind[] = ["info", "tip", "warning", "note"];

export type CalloutText = {
  typeLabel: string;
  info: string;
  tip: string;
  warning: string;
  note: string;
};

const CALLOUT_RAW = /^\[!(info|tip|warning|note)\]([+-]?)$/i;

/** Parses a `wiki_raw` callout marker (case-insensitive), preserving any optional `+`/`-` fold suffix. */
export function parseCalloutMarker(raw: string): { kind: CalloutKind; fold: string } | null {
  const match = CALLOUT_RAW.exec(raw.trim());
  if (match === null) return null;
  const kind = (match[1] ?? "").toLowerCase() as CalloutKind;
  return { kind, fold: match[2] ?? "" };
}

/** Detects whether a `blockquote` node begins with a callout marker `wiki_raw` atom. */
export function calloutOfBlockquote(
  node: ProseMirrorNode,
): { kind: CalloutKind; fold: string; rawOffset: number } | null {
  if (node.type.name !== "blockquote") return null;
  const first = node.firstChild;
  if (first === null || first.type.name !== "paragraph") return null;
  const marker = first.firstChild;
  if (marker === null || marker.type.name !== "wiki_raw") return null;
  const parsed = parseCalloutMarker(String(marker.attrs.raw ?? ""));
  if (parsed === null) return null;
  // Opening of blockquote (+1) + opening of first paragraph (+1) = offset 2 to the wiki_raw atom.
  return { ...parsed, rawOffset: 2 };
}

function makeCalloutIcon(kind: CalloutKind): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  if (kind === "info") {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "10");
    const line1 = document.createElementNS(SVG_NS, "path");
    line1.setAttribute("d", "M12 16v-4");
    const line2 = document.createElementNS(SVG_NS, "path");
    line2.setAttribute("d", "M12 8h.01");
    svg.append(circle, line1, line2);
  } else if (kind === "tip") {
    const bulb = document.createElementNS(SVG_NS, "path");
    bulb.setAttribute(
      "d",
      "M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5",
    );
    const base1 = document.createElementNS(SVG_NS, "path");
    base1.setAttribute("d", "M9 18h6");
    const base2 = document.createElementNS(SVG_NS, "path");
    base2.setAttribute("d", "M10 22h4");
    svg.append(bulb, base1, base2);
  } else if (kind === "warning") {
    const tri = document.createElementNS(SVG_NS, "path");
    tri.setAttribute("d", "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3");
    const stem = document.createElementNS(SVG_NS, "path");
    stem.setAttribute("d", "M12 9v4");
    const dot = document.createElementNS(SVG_NS, "path");
    dot.setAttribute("d", "M12 17h.01");
    svg.append(tri, stem, dot);
  } else {
    const page = document.createElementNS(SVG_NS, "path");
    page.setAttribute("d", "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z");
    const fold = document.createElementNS(SVG_NS, "path");
    fold.setAttribute("d", "M14 2v4a2 2 0 0 0 2 2h4");
    const l1 = document.createElementNS(SVG_NS, "path");
    l1.setAttribute("d", "M10 13H8");
    const l2 = document.createElementNS(SVG_NS, "path");
    l2.setAttribute("d", "M16 17H8");
    svg.append(page, fold, l1, l2);
  }
  return svg;
}

class PlainBlockquoteView implements NodeView {
  readonly dom = document.createElement("blockquote");
  readonly contentDOM = this.dom;

  constructor(private node: ProseMirrorNode) {}

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    if (calloutOfBlockquote(node) !== null) return false;
    this.node = node;
    return true;
  }
}

class CalloutView implements NodeView {
  readonly dom = document.createElement("blockquote");
  readonly contentDOM = document.createElement("div");
  readonly #head = document.createElement("div");
  readonly #icon = document.createElement("span");
  readonly #title = document.createElement("span");
  readonly #select = document.createElement("select");
  #kind: CalloutKind;

  constructor(
    private node: ProseMirrorNode,
    kind: CalloutKind,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly text: () => CalloutText,
    private readonly editableListeners: Set<() => void>,
  ) {
    this.#kind = kind;
    this.dom.className = "wiki-callout";
    this.#head.className = "wiki-callout__head";
    this.#head.contentEditable = "false";

    this.#icon.className = "wiki-callout__icon";
    this.#icon.setAttribute("aria-hidden", "true");

    this.#title.className = "wiki-callout__title";

    this.#select.className = "wiki-callout__select";
    for (const optionKind of CALLOUT_KINDS) {
      const opt = document.createElement("option");
      opt.value = optionKind;
      this.#select.append(opt);
    }
    this.#select.addEventListener("change", this.#onKindChange);

    this.#head.append(this.#icon, this.#title, this.#select);
    this.contentDOM.className = "wiki-callout__body";
    this.dom.append(this.#head, this.contentDOM);

    this.#syncKind(kind);
    this.syncEditable();
    this.editableListeners.add(this.syncEditable);
  }

  #syncKind(kind: CalloutKind) {
    this.#kind = kind;
    const labels = this.text();
    this.dom.dataset.callout = kind;
    this.#icon.replaceChildren(makeCalloutIcon(kind));
    this.#title.textContent = labels[kind];
    this.#select.setAttribute("aria-label", labels.typeLabel);
    for (const option of this.#select.options) {
      const k = option.value as CalloutKind;
      option.textContent = labels[k];
    }
    this.#select.value = kind;
  }

  readonly syncEditable = () => {
    const canEdit = this.view.editable;
    this.#select.hidden = !canEdit;
    this.#select.disabled = !canEdit;
    this.#title.hidden = canEdit;
  };

  readonly #onKindChange = () => {
    if (!this.view.editable) {
      this.#select.value = this.#kind;
      return;
    }
    const nextKind = this.#select.value as CalloutKind;
    if (!CALLOUT_KINDS.includes(nextKind)) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null) return;
    const info = calloutOfBlockquote(current);
    if (info === null || info.kind === nextKind) return;
    const rawPos = pos + info.rawOffset;
    const marker = this.view.state.doc.nodeAt(rawPos);
    if (marker === null || marker.type.name !== "wiki_raw") return;
    this.view.dispatch(
      this.view.state.tr.setNodeMarkup(rawPos, undefined, { raw: `[!${nextKind}]${info.fold}` }),
    );
  };

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    const info = calloutOfBlockquote(node);
    if (info === null) return false;
    this.node = node;
    if (info.kind !== this.#kind) this.#syncKind(info.kind);
    this.syncEditable();
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && this.#head.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.editableListeners.delete(this.syncEditable);
    this.#select.removeEventListener("change", this.#onKindChange);
  }
}

const calloutSyncKey = new PluginKey("wiki-callout-sync");

/** Registers the styled callout NodeView on `blockquote` and keeps edit/read controls in sync. */
export function callouts(text: () => CalloutText): MilkdownPlugin[] {
  const editableListeners = new Set<() => void>();

  const viewPlugin = $view(blockquoteSchema.node, () => (node, view, getPos) => {
    const info = calloutOfBlockquote(node);
    if (info === null) return new PlainBlockquoteView(node);
    return new CalloutView(node, info.kind, view, getPos, text, editableListeners);
  });

  const editableSyncPlugin = $prose(
    () =>
      new Plugin({
        key: calloutSyncKey,
        view(editorView) {
          let lastEditable = editorView.editable;
          return {
            update(view) {
              if (view.editable !== lastEditable) {
                lastEditable = view.editable;
                for (const sync of editableListeners) sync();
              }
            },
          };
        },
      }),
  );

  return [viewPlugin, editableSyncPlugin];
}
