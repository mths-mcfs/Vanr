// The editor of a formula: what the person types is checked as they type by the same engine the server
// runs, the part that is wrong is underlined in place, and properties and functions complete by name. The
// result on the first row shows below. CodeMirror comes with it, so it loads with the first formula opened.
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  closeCompletion,
  completionStatus,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { type Diagnostic, setDiagnostics } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { BasePropDef, BaseRow, BaseTable } from "@vanr/contract";
import { FUNCTION_NAMES } from "@vanr/engine/formula/functions";
import { FORMULA_LIMITS, FormulaSyntaxError, type Span, tokenize } from "@vanr/engine/formula/syntax";
import { Field, useFieldControl } from "@vanr/ui";
import { type RefObject, useDeferredValue, useEffect, useId, useMemo, useRef } from "react";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { type Names, previewOf, typeKey } from "./model.ts";

const SHOWN_ERRORS = 3;

/** CodeMirror writes its own sheet into the page: every color, face and size it would pick is a token here. */
export const FORMULA_THEME = {
  "&": { color: "var(--vr-fg)", backgroundColor: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--vr-font-mono)",
    fontSize: "var(--vr-text-sm)",
    lineHeight: "var(--vr-text-sm-lh)",
  },
  ".cm-content": {
    minHeight: "calc(4 * var(--vr-text-sm-lh))",
    padding: "0",
    caretColor: "var(--vr-fg)",
  },
  ".cm-content ::selection": { backgroundColor: "var(--vr-accent)", color: "var(--vr-on-accent)" },
  ".cm-line": { padding: "0" },
  ".cm-lintRange-error": {
    backgroundImage: "none",
    backgroundColor: "var(--vr-danger-wash)",
    textDecoration: "underline wavy var(--vr-danger-fg)",
    textUnderlineOffset: "var(--vr-ring)",
  },
  ".cm-lintRange-active": { backgroundColor: "var(--vr-danger-wash)" },
  ".cm-tooltip": {
    overflow: "hidden",
    border: "var(--vr-border) solid var(--vr-line)",
    borderRadius: "var(--vr-radius-2)",
    backgroundColor: "var(--vr-bg-overlay)",
    boxShadow: "var(--vr-shadow-float)",
    color: "var(--vr-fg)",
  },
  ".cm-diagnostic": {
    marginLeft: "0",
    padding: "var(--vr-space-1) var(--vr-space-2)",
    fontFamily: "var(--vr-font-ui)",
    fontSize: "var(--vr-text-sm)",
    lineHeight: "var(--vr-text-sm-lh)",
  },
  ".cm-diagnostic-error": { borderLeft: "var(--vr-ring) solid var(--vr-danger-fg)" },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    "& > ul": {
      fontFamily: "var(--vr-font-mono)",
      fontSize: "var(--vr-text-sm)",
      "& > li": { padding: "var(--vr-space-1) var(--vr-space-2)", lineHeight: "var(--vr-text-sm-lh)" },
    },
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    background: "var(--vr-bg-active)",
    color: "var(--vr-fg)",
    outline: "var(--vr-ring) solid var(--vr-focus)",
    outlineOffset: "calc(-1 * var(--vr-ring))",
  },
  ".cm-completionDetail": {
    color: "var(--vr-fg-muted)",
    fontFamily: "var(--vr-font-ui)",
    fontStyle: "normal",
  },
};

/**
 * The marks of a formula's errors. An error at the very end has no text of its own, so it takes the last
 * character; an empty formula has nothing to mark.
 */
export function diagnosticsOf(
  length: number,
  problems: readonly { at: Span; message: string }[],
): Diagnostic[] {
  if (length === 0) return [];
  return problems.map(({ at, message }) => {
    const from = Math.min(Math.max(at[0], 0), length - 1);
    return { from, to: Math.min(Math.max(at[1], from + 1), length), severity: "error", message };
  });
}

/** A property as a formula names it. */
const propRef = (name: string) => `prop("${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;

/** Where the text ends: in a text (and where it starts), in a comment, or in the formula itself. */
function placeAt(before: string): { in: "text"; from: number } | { in: "comment" | "formula" } {
  // A character no formula takes: the engine stops at it, unless a text or a comment swallowed it.
  try {
    tokenize(`${before}\0`);
    return { in: "comment" };
  } catch (error) {
    if (!(error instanceof FormulaSyntaxError)) throw error;
    const { code, at } = error.error;
    if (code === "unterminated_string") return { in: "text", from: at[0] };
    return { in: code === "unterminated_comment" ? "comment" : "formula" };
  }
}

/**
 * How much of `prop("…")` is written after the cursor, inside its text: the rest of the name up to its `")`.
 * A reference that isn't closed ends at the cursor, or at what is there of its end.
 */
function restOfRef(after: string, quote: string): number {
  for (let i = 0; i < after.length; i++) {
    if (after[i] === "\\") i++;
    else if (after[i] === quote) {
      const close = /^\s*\)/.exec(after.slice(i + 1));
      if (close !== null) return i + 1 + close[0].length;
      if (i === 0) return 1;
      break;
    }
  }
  return /^\s*\)/.exec(after)?.[0].length ?? 0;
}

/** Writes a completion over what was there, and leaves the cursor `past` characters after it. */
const write = (view: EditorView, from: number, to: number, insert: string, past = 0) =>
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length + past },
    userEvent: "input.complete",
  });

/** How much of a name is written after a cursor in the middle of it. */
const restOfWord = (after: string) => /^[\p{L}\p{N}_]*/u.exec(after)?.[0].length ?? 0;

/** What completes at the cursor: the properties inside `prop("…")`, and them and the functions elsewhere. */
export function completeFormula(
  context: CompletionContext,
  defs: readonly BasePropDef[],
  labels: { property: string; function: string },
): CompletionResult | null {
  const { state, pos } = context;
  const before = state.sliceDoc(0, pos);
  const place = placeAt(before);
  if (place.in === "comment") return null;
  const inText = place.in === "text";
  if (inText && !/\bprop\s*\(\s*$/.test(before.slice(0, place.from))) return null;

  const properties = defs.map(
    ({ name }): Completion => ({
      label: name,
      detail: labels.property,
      type: "property",
      boost: 1,
      apply: (view, _completion, from, to) => {
        // The text may have changed since it was asked: only the editor's own is read here.
        const doc = view.state.doc.toString();
        const start = inText ? doc.lastIndexOf("prop", from - 1) : from;
        const end = to + (inText ? restOfRef(doc.slice(to), doc[from - 1] ?? "") : restOfWord(doc.slice(to)));
        write(view, start, end, propRef(name));
      },
    }),
  );
  if (inText) return { from: place.from + 1, options: properties, validFor: /^[^"'\\]*$/ };

  const word = context.matchBefore(/[\p{L}_][\p{L}\p{N}_]*/u);
  if (word === null && !context.explicit) return null;
  const from = word?.from ?? pos;
  const functions = FUNCTION_NAMES.map(
    (name): Completion => ({
      label: name,
      detail: labels.function,
      type: "function",
      apply: (view, _completion, from, to) => {
        // A call that is already open keeps its parenthesis, and the cursor goes inside it.
        const after = view.state.sliceDoc(to);
        const word = restOfWord(after);
        const open = /^\s*\(/.exec(after.slice(word))?.[0] ?? "";
        write(view, from, to + word, open === "" ? `${name}(` : name, open.length);
      },
    }),
  );
  // After a dot only a function can come: `x.round()`.
  const dotted = /\.\s*$/.test(before.slice(0, from));
  return { from, options: dotted ? functions : [...properties, ...functions], validFor: /^[\p{L}\p{N}_]*$/u };
}

/** The text itself: a CodeMirror that keeps what is typed, and says it on each change. */
function FormulaText({
  initial,
  view,
  describedBy,
  onChange,
  complete,
}: {
  initial: string;
  view: RefObject<EditorView | null>;
  describedBy: string;
  onChange: (value: string) => void;
  complete: (context: CompletionContext) => CompletionResult | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const wiring = useFieldControl({ "aria-describedby": describedBy }, { kind: "group" });
  const latest = useRef({ onChange, complete });
  latest.current = { onChange, complete };
  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor is made once and holds its own text.
  useEffect(() => {
    if (box.current === null) return;
    const editor = new EditorView({
      parent: box.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          autocompletion({ override: [(context) => latest.current.complete(context)], icons: false }),
          // No longer than the engine takes; a formula that already is can still be cut.
          EditorState.changeFilter.of(
            ({ newDoc, startState }) =>
              newDoc.length <= Math.max(FORMULA_LIMITS.maxLength, startState.doc.length),
          ),
          EditorView.lineWrapping,
          EditorView.theme(FORMULA_THEME),
          EditorView.contentAttributes.of({
            "aria-labelledby": wiring["aria-labelledby"] ?? "",
            "aria-describedby": wiring["aria-describedby"] ?? "",
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    // Escape with the list of completions open closes the list, not the dialog around the editor, which
    // listens on the document.
    const closeFirst = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !editor.hasFocus || completionStatus(editor.state) === null) return;
      closeCompletion(editor);
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", closeFirst, true);
    return () => {
      window.removeEventListener("keydown", closeFirst, true);
      view.current = null;
      editor.destroy();
    };
  }, []);
  return <div ref={box} className="bases__formula" />;
}

export default function FormulaEditor({
  value,
  onChange,
  table,
  selfId,
  sample,
  names,
}: {
  /** The text it starts with; from there on the editor holds it, and says each change. */
  value: string;
  onChange: (value: string) => void;
  table: BaseTable;
  selfId?: string;
  sample: BaseRow | null;
  names: Names;
}) {
  const t = useMessages("files");
  const lookup = useLookup("files");
  const { locale } = useLocale();
  const clock = useClock();
  const view = useRef<EditorView>(null);
  const deferred = useDeferredValue(value);
  const defs = useMemo(() => table.defs.filter((def) => def.id !== selfId), [table.defs, selfId]);
  const preview = useMemo(
    () =>
      previewOf(deferred, table.defs, sample, {
        now: clock.now(),
        names,
        locale,
        ...(selfId !== undefined && { selfId }),
      }),
    [deferred, table.defs, sample, names, locale, selfId, clock],
  );
  const problems = useMemo(
    () =>
      (preview.kind === "errors" ? preview.errors : []).map(({ code, at, detail }) => ({
        key: `${code}:${at[0]}`,
        at,
        message:
          lookup(`formula.error.${code}`, { name: String(detail?.name ?? "") }) ??
          t("formula.error.other", { code }),
      })),
    [preview, lookup, t],
  );
  useEffect(() => {
    const editor = view.current;
    // The problems are of the text they were worked out on; a newer one brings its own.
    if (editor === null || editor.state.doc.toString() !== deferred) return;
    editor.dispatch(setDiagnostics(editor.state, diagnosticsOf(deferred.length, problems)));
  }, [deferred, problems]);

  const insert = (snippet: string) => {
    const editor = view.current;
    if (editor === null) return;
    const { from, to } = editor.state.selection.main;
    const before = editor.state.sliceDoc(Math.max(0, from - 1), from);
    const spaced = /[\p{L}\p{N}_)\]"']/u.test(before) ? ` ${snippet}` : snippet;
    editor.dispatch({
      changes: { from, to, insert: spaced },
      selection: { anchor: from + spaced.length },
      userEvent: "input",
    });
    editor.focus();
  };
  const typeLabel = (type: string) => lookup(`formula.type.${typeKey(type)}`) ?? type;
  const id = useId();
  return (
    <div className="files__stack">
      <Field
        label={t("formula.label")}
        hint={t("formula.help")}
        onClick={(event) => event.target instanceof HTMLLabelElement && view.current?.focus()}
      >
        <FormulaText
          initial={value}
          view={view}
          describedBy={id}
          onChange={onChange}
          complete={(context) =>
            completeFormula(context, defs, {
              property: t("formula.property"),
              function: t("formula.function"),
            })
          }
        />
      </Field>
      <output id={id} className="bases__preview" aria-live="polite">
        {preview.kind === "errors" ? (
          <ul className="bases__formula-errors">
            {problems.slice(0, SHOWN_ERRORS).map((each) => (
              <li key={each.key}>{each.message}</li>
            ))}
          </ul>
        ) : (
          <>
            <span>{t("formula.result", { type: typeLabel(preview.type) })}</span>
            <span>
              {preview.kind === "runtime"
                ? (lookup(`formula.runtime.${preview.code}`) ??
                  t("formula.error.other", { code: preview.code }))
                : sample === null
                  ? t("formula.noSample")
                  : t("formula.preview", { value: preview.text === "" ? "—" : preview.text })}
            </span>
          </>
        )}
      </output>
      <details className="bases__refs">
        <summary>{t("formula.properties")}</summary>
        <div className="bases__chips">
          {defs.map((def) => (
            <button
              key={def.id}
              type="button"
              className="files__operator"
              onClick={() => insert(propRef(def.name))}
            >
              {def.name}
            </button>
          ))}
        </div>
      </details>
      <details className="bases__refs">
        <summary>{t("formula.functions")}</summary>
        <div className="bases__chips">
          {FUNCTION_NAMES.map((fn) => (
            <button key={fn} type="button" className="files__operator" onClick={() => insert(`${fn}(`)}>
              {fn}
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}
