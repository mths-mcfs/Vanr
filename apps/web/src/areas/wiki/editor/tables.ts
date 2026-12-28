import { type RenderType, TableNodeView, tableBlockConfig } from "@milkdown/kit/component/table-block";
import type { Ctx } from "@milkdown/kit/ctx";
import { tableSchema } from "@milkdown/kit/preset/gfm";
import type { Node } from "@milkdown/kit/prose/model";
import { $view } from "@milkdown/kit/utils";

const ICONS: Record<RenderType, string> = {
  add_row: "M5 12h14M12 5v14",
  add_col: "M5 12h14M12 5v14",
  delete_row: "M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5",
  delete_col: "M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5",
  align_col_left: "M21 6H3M15 12H3M17 18H3",
  align_col_center: "M21 6H3M17 12H7M19 18H5",
  align_col_right: "M21 6H3M21 12H9M21 18H7",
  col_drag_handle: "M5 9h.01M12 9h.01M19 9h.01M5 15h.01M12 15h.01M19 15h.01",
  row_drag_handle: "M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01",
};

export const configureTables = (name: (control: RenderType) => string) => (ctx: Ctx) =>
  ctx.set(tableBlockConfig.key, {
    renderButton: (control) =>
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[control]}"></path></svg><span class="vr-visually-hidden">${name(control)}</span>`,
  });

class Table extends TableNodeView {
  constructor(...made: ConstructorParameters<typeof TableNodeView>) {
    super(...made);
    // Milkdown align/delete buttons ignore keyboard clicks (`detail === 0`); handle them on click.
    this.dom.addEventListener("click", (event) => {
      if (event.detail !== 0 || !(event.target instanceof Element)) return;
      event.target.closest(".button-group button")?.dispatchEvent(new PointerEvent("pointerdown"));
    });
  }

  // Skip table rebuilds on mark-only updates to preserve horizontal scroll and active controls.
  override update(node: Node): boolean {
    if (!node.eq(this.node)) return super.update(node);
    this.node = node;
    return true;
  }

  // Default click selects the whole cell; place the caret at click position instead.
  override stopEvent(event: Event): boolean {
    const pressed = event.type === "mousedown" || event.type === "pointerdown";
    const control = event.target instanceof Element && event.target.closest("button") !== null;
    return pressed && !control ? false : super.stopEvent(event);
  }
}

export const tables = [
  tableBlockConfig,
  $view(tableSchema.node, (ctx) => (node, view, getPos) => new Table(ctx, node, view, getPos)),
].flat();
