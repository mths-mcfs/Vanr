// The formula editor: what completes at the cursor and what it writes, where an error is underlined, and a
// sheet of its own made only of Vanr's tokens.
import { describe, expect, test } from "bun:test";
import { CompletionContext, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { BasePropDef } from "@vanr/contract";
import { FORMULA_LIMITS } from "@vanr/engine/formula/syntax";
import { accentPalettes, contrast, readStyles } from "../../../../../../packages/ui/test/tokens.ts";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { formulaView, writeFormula } from "../../../../test/formula.ts";
import { completeFormula, diagnosticsOf, FORMULA_THEME } from "./FormulaEditor.tsx";
import { previewOf } from "./model.ts";

const defs: BasePropDef[] = [
  { id: "hours", name: "Hours", type: "number" },
  { id: "quoted", name: 'The "big" one', type: "number" },
];
const labels = { property: "Property", function: "Function" };

/** The completions where the text has a "|". */
function at(text: string, explicit = false) {
  const pos = text.indexOf("|");
  const state = EditorState.create({ doc: text.replace("|", ""), selection: { anchor: pos } });
  return { state, result: completeFormula(new CompletionContext(state, pos, explicit), defs, labels) };
}
const names = (text: string, explicit?: boolean) => at(text, explicit).result?.options.map((o) => o.label);

/** The text (with "|" at the cursor) after a completion is taken. */
function taken(text: string, label: string) {
  const { state, result } = at(text);
  const option = result?.options.find((each) => each.label === label);
  if (option === undefined || result == null) throw new Error(`${label} is not offered`);
  const view = new EditorView({ state });
  if (typeof option.apply === "function") option.apply(view, option, result.from, state.selection.main.head);
  else {
    const insert = option.apply ?? label;
    view.dispatch({
      changes: { from: result.from, to: state.selection.main.head, insert },
      selection: { anchor: result.from + insert.length },
    });
  }
  const { head } = view.state.selection.main;
  const after = `${view.state.sliceDoc(0, head)}|${view.state.sliceDoc(head)}`;
  view.destroy();
  return after;
}

describe("completion", () => {
  test("a word offers the properties and every function", () => {
    expect(names("ro|")).toEqual(expect.arrayContaining(["Hours", 'The "big" one', "round", "if"]));
    expect(taken("ro|", "round")).toBe("round(|");
    expect(taken("1 + Ho|", "Hours")).toBe('1 + prop("Hours")|');
    expect(taken("1 + Ho|urs", "Hours")).toBe('1 + prop("Hours")|');
  });

  test("a function taken in a call that is open keeps its parenthesis", () => {
    expect(taken("rou|(2.5)", "round")).toBe("round(|2.5)");
    expect(taken("ro|u (2.5)", "round")).toBe("round (|2.5)");
    expect(taken("rou| + (2)", "round")).toBe("round(| + (2)");
  });

  test('inside prop("…") only the properties, and the reference is written whole', () => {
    expect(names('prop("|')).toEqual(["Hours", 'The "big" one']);
    expect(taken('prop("Ho|', "Hours")).toBe('prop("Hours")|');
    expect(taken('2 * prop("Ho|") + 1', "Hours")).toBe('2 * prop("Hours")| + 1');
    expect(taken("prop( 'Ho|", "Hours")).toBe('prop("Hours")|');
    expect(taken('prop("The|', 'The "big" one')).toBe('prop("The \\"big\\" one")|');
  });

  test("from the middle of a name, the rest of the reference goes with it, and only that", () => {
    expect(taken('prop("Ho|urs") + 1', "Hours")).toBe('prop("Hours")| + 1');
    expect(taken("round(prop('Ho|urs' ) * 2)", "Hours")).toBe('round(prop("Hours")| * 2)');
    expect(taken('prop("The| \\"big\\" one") + 1', "Hours")).toBe('prop("Hours")| + 1');
    expect(taken('prop("prop|")', "Hours")).toBe('prop("Hours")|');
    // Not closed: what comes after is another part of the formula.
    expect(taken('prop("Ho| + prop("Hours")', "Hours")).toBe('prop("Hours")| + prop("Hours")');
    expect(taken('prop("Ho|) + 1', "Hours")).toBe('prop("Hours")| + 1');
    expect(taken('prop("Ho|" + 1', "Hours")).toBe('prop("Hours")| + 1');
  });

  test("a completion taken after the text changed writes over the text that is there", () => {
    const { state, result } = at('prop("H|")');
    const option = result?.options.find((each) => each.label === "Hours");
    if (typeof option?.apply !== "function" || result == null) throw new Error("Hours is not offered");
    const view = new EditorView({ state });
    view.dispatch({
      changes: [
        { from: 0, insert: "10 + " },
        { from: 7, insert: "ou" },
        { from: 9, insert: " * 2" },
      ],
    });
    expect(view.state.doc.toString()).toBe('10 + prop("Hou") * 2');
    option.apply(view, option, result.from + 5, 14);
    expect(view.state.doc.toString()).toBe('10 + prop("Hours") * 2');
    view.destroy();
  });

  test("after a dot only functions; in another text or a comment, nothing", () => {
    expect(names('prop("Hours").ro|')).toContain("round");
    expect(names('prop("Hours").ro|')).not.toContain("Hours");
    for (const text of ['"Ho|', 'concat("Ho|', "/* Ho|", "1 // Ho|"])
      expect(names(text, true)).toBeUndefined();
  });

  test("an empty place offers nothing until it is asked", () => {
    expect(names("1 + |")).toBeUndefined();
    expect(names("1 + |", true)).toContain("Hours");
    expect(names("# Ho|")).toContain("Hours");
  });
});

describe("the marks of errors", () => {
  const marked = (text: string) => {
    const preview = previewOf(text, defs, null, { now: 0, names: () => "", locale: "en" });
    if (preview.kind !== "errors") throw new Error("no error");
    return diagnosticsOf(
      text.length,
      preview.errors.map(({ at, code }) => ({ at, message: code })),
    ).map(({ from, to, message }) => [text.slice(from, to), message]);
  };

  test("fall on what the engine points at", () => {
    expect(marked('1 + prop("Nope")')).toEqual([['"Nope"', "unknown_prop"]]);
    expect(marked("1 + # 2")).toEqual([["#", "unexpected_char"]]);
    expect(marked('concat("a')).toEqual([['"a', "unterminated_string"]]);
  });

  test("an error at the end takes the last character, and an empty formula has none", () => {
    expect(marked("(1 + 2")).toEqual([["2", "expected"]]);
    expect(marked("")).toEqual([]);
    expect(diagnosticsOf(3, [{ at: [9, 20], message: "x" }])).toMatchObject([{ from: 2, to: 3 }]);
  });
});

describe("in the property's dialog", () => {
  async function openFormula() {
    const server = newServer();
    const tasks = server.bases.bases[0];
    if (tasks === undefined) throw new Error("no seeded base");
    const path = `/workspace/workspace_birchwood/bases/${tasks.id}`;
    const app = await renderApp({ path, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New property" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New property" }));
    await app.user.type(dialog.getByRole("textbox", { name: /Name/ }), "Double");
    await app.user.selectOptions(dialog.getByRole("combobox", { name: "Type" }), "Formula");
    const formula = await dialog.findByRole("textbox", { name: "Formula" });
    return { app, tasks, dialog, formula };
  }
  const underlined = () =>
    [...document.querySelectorAll(".cm-lintRange-error")].map((each) => each.textContent);

  test("an error is underlined in place, goes once it is fixed, and the formula is saved", async () => {
    const { app, tasks, dialog, formula } = await openFormula();
    await writeFormula(formula, 'prop("Nope") * 2');
    await dialog.findByText("There is no property named Nope.");
    expect(underlined()).toEqual(['"Nope"']);
    await writeFormula(formula, "");
    await app.user.click(dialog.getByText("Properties"));
    await app.user.click(dialog.getByRole("button", { name: "Hours" }));
    expect(formulaView(formula).state.doc.toString()).toBe('prop("Hours")');
    await dialog.findByText("On the first row: 2");
    expect(underlined()).toEqual([]);
    await app.user.click(dialog.getByRole("button", { name: "Save property" }));
    await waitFor(() =>
      expect(tasks.table.defs.at(-1)).toMatchObject({
        name: "Double",
        formula: { expression: 'prop("Hours")' },
      }),
    );
  });

  test("a formula is no longer than the engine takes", async () => {
    const { formula } = await openFormula();
    const view = formulaView(formula);
    await writeFormula(formula, "1".repeat(FORMULA_LIMITS.maxLength));
    act(() => view.dispatch({ changes: { from: 0, insert: "2" } }));
    expect(view.state.doc.length).toBe(FORMULA_LIMITS.maxLength);
    act(() => view.dispatch({ changes: { from: 0, to: 1 } }));
    expect(view.state.doc.length).toBe(FORMULA_LIMITS.maxLength - 1);
  });

  test("Escape closes the completions first, and the dialog after", async () => {
    const { app, formula } = await openFormula();
    const view = formulaView(formula);
    await writeFormula(formula, "ro");
    act(() => view.focus());
    act(() => void startCompletion(view));
    await waitFor(() => expect(currentCompletions(view.state).length).toBeGreaterThan(0));
    await app.user.keyboard("{Escape}");
    expect(currentCompletions(view.state)).toHaveLength(0);
    expect(screen.queryByRole("dialog") === null).toBe(false);
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });
});

test("what is selected, in the text and in the list, stands out in every accent and theme", () => {
  const text = FORMULA_THEME[".cm-content ::selection"];
  const option = FORMULA_THEME[".cm-tooltip-autocomplete ul li[aria-selected]"];
  const pairs: [string, string, number][] = [
    [text.backgroundColor, "var(--vr-bg-raised)", 3],
    [text.backgroundColor, FORMULA_THEME[".cm-lintRange-error"].backgroundColor, 3],
    [text.color, text.backgroundColor, 4.5],
    [option.outline, option.background, 3],
    [option.outline, FORMULA_THEME[".cm-tooltip"].backgroundColor, 3],
    [option.color, option.background, 4.5],
    [FORMULA_THEME[".cm-completionDetail"].color, option.background, 4.5],
  ];
  const token = (value: string) =>
    value
      .match(/--vr-[a-z-]+/g)
      ?.at(-1)
      ?.slice("--vr-".length) ?? "";
  for (const [accent, tokens] of accentPalettes(readStyles("tokens.css")))
    for (const theme of ["light", "dark"] as const)
      for (const [a, b, least] of pairs) {
        const [first = "", second = ""] = [a, b].map((each) => tokens.get(token(each))?.[theme]);
        expect([accent, theme, a, b, contrast(first, second) >= least]).toEqual([accent, theme, a, b, true]);
      }
});

test("the sheet CodeMirror gets names only tokens", () => {
  const rules = (spec: object): [string, string][] =>
    Object.entries(spec).flatMap(([key, value]) =>
      typeof value === "object" ? rules(value) : [[key, String(value)] as [string, string]],
    );
  const all = rules(FORMULA_THEME);
  expect(all.length).toBeGreaterThan(20);
  const styled = /color|background|font(Family|Size|Weight)|lineHeight|^border|shadow|textDecoration/i;
  const free = new Set(["transparent", "none"]);
  expect(
    all.filter(([key, value]) => styled.test(key) && !value.includes("var(--vr-") && !free.has(value)),
  ).toEqual([]);
  const tokens = readStyles("tokens.css");
  const named = all.flatMap(([, value]) => [...value.matchAll(/var\((--vr-[a-z0-9-]+)\)/g)].map((m) => m[1]));
  expect(named.filter((name) => !tokens.includes(`${name}:`))).toEqual([]);
  expect(all.filter(([, value]) => /#[0-9a-f]{3}|\b(rgb|hsl|okl)|decision/i.test(value))).toEqual([]);
  expect(all.filter(([key]) => /^(animation|transition)/.test(key))).toEqual([]);
});
