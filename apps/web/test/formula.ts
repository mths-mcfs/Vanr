// Writing a formula in a test: the editor is a CodeMirror, whose typing needs a browser's selection and
// layout, so the text goes in as the change its own typing makes.
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";

export function formulaView(textbox: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(textbox);
  if (view === null) throw new Error("no formula editor here");
  return view;
}

/** Replaces the whole formula, with the cursor at its end. */
export async function writeFormula(textbox: HTMLElement, text: string) {
  const view = formulaView(textbox);
  await act(async () =>
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: "input.type",
    }),
  );
}
