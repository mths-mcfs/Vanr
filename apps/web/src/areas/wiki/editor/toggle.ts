// Interactive collapsible toggle blocks (`<details><summary>...</summary>...</details>`).
// Collapse state is purely visual (local to the mounted DOM): collapsing or expanding never
// dispatches a ProseMirror transaction and never mutates the Y.Doc. Both `toggle_summary` and
// the body `block*` stay inline-editable in edit mode, while the chevron button works with
// pointer and keyboard (Enter / Space) in both edit and read-only modes.
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView, NodeView } from "@milkdown/kit/prose/view";
import { $prose, $view } from "@milkdown/kit/utils";
import { toggleNode, toggleSummaryNode } from "@vanr/engine/wiki/milkdown";

const SVG_NS = "http://www.w3.org/2000/svg";

export type ToggleText = {
  expand: string;
  collapse: string;
};

type ToggleController = {
  isOpen: () => boolean;
  setOpen: (next: boolean) => void;
  toggle: () => void;
  attachButton: (button: HTMLButtonElement) => () => void;
};

const controllers = new WeakMap<HTMLElement, ToggleController>();

function makeChevronIcon(): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "wiki-toggle__chevron");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "m9 18 6-6-6-6");
  svg.append(path);
  return svg;
}

class ToggleView implements NodeView {
  readonly dom = document.createElement("details");
  readonly contentDOM = this.dom;
  #open = true;
  #button: HTMLButtonElement | null = null;

  constructor(
    private node: ProseMirrorNode,
    private readonly text: () => ToggleText,
  ) {
    this.dom.className = "wiki-toggle";
    // Keep native `<details>` open so the browser never hides `<summary>` or hijacks Space while
    // editing; visual collapse is driven cleanly by `data-open`.
    this.dom.open = true;
    this.dom.dataset.open = "true";
    this.dom.addEventListener("toggle", this.#keepNativeOpen);

    controllers.set(this.dom, {
      isOpen: () => this.#open,
      setOpen: (next) => this.#setOpen(next),
      toggle: () => this.#setOpen(!this.#open),
      attachButton: (button) => {
        this.#button = button;
        this.#syncButton();
        return () => {
          if (this.#button === button) this.#button = null;
        };
      },
    });
  }

  readonly #keepNativeOpen = () => {
    if (!this.dom.open) this.dom.open = true;
  };

  #setOpen(next: boolean) {
    this.#open = next;
    this.dom.dataset.open = String(next);
    this.#syncButton();
  }

  #syncButton() {
    if (this.#button === null) return;
    const labels = this.text();
    this.#button.setAttribute("aria-expanded", String(this.#open));
    this.#button.setAttribute("aria-label", this.#open ? labels.collapse : labels.expand);
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.#syncButton();
    return true;
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    return mutation.type === "attributes" && mutation.target === this.dom;
  }

  destroy() {
    this.dom.removeEventListener("toggle", this.#keepNativeOpen);
    controllers.delete(this.dom);
    this.#button = null;
  }
}

class ToggleSummaryView implements NodeView {
  readonly dom = document.createElement("summary");
  readonly contentDOM = document.createElement("span");
  readonly #button = document.createElement("button");
  #detachButton: (() => void) | null = null;

  constructor(
    private node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly text: () => ToggleText,
  ) {
    this.dom.className = "wiki-toggle__summary";

    this.#button.type = "button";
    this.#button.className = "wiki-toggle__trigger";
    this.#button.contentEditable = "false";
    this.#button.setAttribute("aria-expanded", "true");
    this.#button.setAttribute("aria-label", this.text().collapse);
    this.#button.append(makeChevronIcon());
    this.#button.addEventListener("click", this.#onButtonClick);
    this.#button.addEventListener("keydown", this.#onButtonKeyDown);

    this.contentDOM.className = "wiki-toggle__title";
    this.dom.append(this.#button, this.contentDOM);
    this.dom.addEventListener("click", this.#onSummaryClick);
  }

  #controller(): ToggleController | null {
    const parent = this.dom.parentElement;
    if (parent === null) return null;
    const ctrl = controllers.get(parent) ?? null;
    if (ctrl !== null && this.#detachButton === null) {
      this.#detachButton = ctrl.attachButton(this.#button);
    }
    return ctrl;
  }

  #toggle() {
    const ctrl = this.#controller();
    if (ctrl !== null) {
      ctrl.toggle();
      return;
    }
    // Fallback if mounted without ToggleView.
    const next = this.#button.getAttribute("aria-expanded") !== "true";
    this.#button.setAttribute("aria-expanded", String(next));
    const labels = this.text();
    this.#button.setAttribute("aria-label", next ? labels.collapse : labels.expand);
  }

  readonly #onButtonClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    this.#toggle();
  };

  readonly #onButtonKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    this.#toggle();
  };

  readonly #onSummaryClick = (event: MouseEvent) => {
    // Prevent native `<summary>` from toggling `<details>` behind our back while placing the caret.
    event.preventDefault();
    if (this.view.editable) return;
    if (event.target instanceof globalThis.Node && this.#button.contains(event.target)) return;
    const selection = window.getSelection();
    if (selection !== null && !selection.isCollapsed) return;
    this.#controller()?.toggle();
  };

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.#controller();
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && this.#button.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.#detachButton?.();
    this.#detachButton = null;
    this.#button.removeEventListener("click", this.#onButtonClick);
    this.#button.removeEventListener("keydown", this.#onButtonKeyDown);
    this.dom.removeEventListener("click", this.#onSummaryClick);
  }
}

const toggleKeymapKey = new PluginKey("wiki-toggle-keymap");

/**
 * Pressing Enter inside `toggle_summary` moves into (or creates) the first body paragraph inside
 * the toggle and expands the toggle locally so the user sees what they are editing.
 */
function handleSummaryEnter(view: EditorView, event: KeyboardEvent): boolean {
  if (
    !view.editable ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.isComposing
  ) {
    return false;
  }
  const { selection } = view.state;
  if (!(selection instanceof TextSelection)) return false;
  const { $from, $to } = selection;
  if ($from.parent.type.name !== "toggle_summary" || $to.parent.type.name !== "toggle_summary") return false;
  if ($from.depth < 2 || $from.node($from.depth - 1).type.name !== "toggle") return false;

  const paragraph = view.state.schema.nodes.paragraph;
  if (paragraph === undefined) return false;

  const toggleDepth = $from.depth - 1;
  const togglePos = $from.before(toggleDepth);
  const summaryEnd = $from.end($from.depth);
  const trailing = view.state.doc.textBetween($to.pos, summaryEnd);

  const tr = view.state.tr;
  if ($to.pos < summaryEnd) {
    tr.delete($from.pos, summaryEnd);
  } else if ($from.pos < $to.pos) {
    tr.delete($from.pos, $to.pos);
  }

  const mappedToggle = tr.doc.nodeAt(togglePos);
  const mappedSummary = mappedToggle?.firstChild;
  if (mappedToggle === null || mappedSummary === null || mappedSummary === undefined) return false;

  const afterSummaryPos = togglePos + 1 + mappedSummary.nodeSize;
  const firstBody = mappedToggle.childCount > 1 ? mappedToggle.child(1) : null;

  if (trailing === "" && firstBody !== null && firstBody.type === paragraph && firstBody.content.size === 0) {
    tr.setSelection(TextSelection.create(tr.doc, afterSummaryPos + 1));
  } else {
    const newPara = paragraph.create(null, trailing !== "" ? [view.state.schema.text(trailing)] : []);
    tr.insert(afterSummaryPos, newPara);
    tr.setSelection(TextSelection.create(tr.doc, afterSummaryPos + 1));
  }

  view.dispatch(tr.scrollIntoView());

  const dom = view.nodeDOM(togglePos);
  if (dom instanceof HTMLElement) {
    controllers.get(dom)?.setOpen(true);
  }
  return true;
}

/** Registers interactive toggle NodeViews (`toggle` + `toggle_summary`) and Enter key handling. */
export function toggles(text: () => ToggleText): MilkdownPlugin[] {
  return [
    $view(toggleNode.node, () => (node) => new ToggleView(node, text)),
    $view(toggleSummaryNode.node, () => (node, view) => new ToggleSummaryView(node, view, text)),
    $prose(
      () =>
        new Plugin({
          key: toggleKeymapKey,
          props: {
            handleKeyDown: handleSummaryEnter,
          },
        }),
    ),
  ];
}
