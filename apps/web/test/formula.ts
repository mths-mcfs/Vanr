import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";

export function formulaView(textbox: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(textbox);
  if (view === null) throw new Error("no formula editor here");
  return view;
}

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
